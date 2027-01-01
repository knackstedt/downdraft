// ============================================================================
// doc-backend.ts — the doc-owning side of the html-ui split.
//
// `createDocBackend(spawnWorker)` returns either a real Worker backend (docs +
// raster off the main thread — the production path) or an in-process backend
// used when workers/FFI are unavailable (bundled builds, tests, bakeoff).
// Both expose the same postMessage-shaped surface so the host can't tell the
// difference.
// ============================================================================

import type { UiToWorker, WorkerToUi } from "./protocol";

export interface DocBackend {
  /** "worker" = docs + raster off the main thread; "local" = in-process. */
  readonly kind: "worker" | "local";
  readonly worker?: Worker;
  post(msg: UiToWorker, transfer?: Transferable[]): void;
  onMessage(fn: (msg: WorkerToUi) => void): void;
  dispose(): void;
}

/** In-process backend — same code path as the worker, minus the thread. */
export function createLocalBackend(): DocBackend {
  let sink: ((m: WorkerToUi) => void) | null = null;
  let core: { handle(m: UiToWorker): void; dispose(): void } | null = null;
  return {
    kind: "local",
    post(msg) {
      if (!core) core = createDocCore((m) => sink?.(m));
      core.handle(msg);
    },
    onMessage(fn) { sink = fn; },
    dispose() { core?.dispose(); core = null; },
  };
}

/** Worker backend — the production path. */
export function createWorkerBackend(worker: Worker): DocBackend {
  return {
    kind: "worker",
    worker,
    post(msg, transfer) { worker.postMessage(msg, transfer ?? []); },
    onMessage(fn) {
      worker.addEventListener("message", (e: MessageEvent) => fn(e.data as WorkerToUi));
    },
    dispose() {
      // terminate() fires a contentless "error" event on some runtimes —
      // flag it so the host's error listener can tell expected teardown
      // from a real worker fault.
      (worker as any).__ddExpectTerminate = true;
      worker.terminate();
    },
  };
}

// ── Shared doc core — used by both the worker script and the local backend ──

import { OsrDoc, osrLoadError, registerOsrResource } from "@downdraft/engine/libraries/blitz-ui/native-osr-ffi";

/** Appended to doc HTML when the cdylib exports caret geometry — the host
 *  draws an animated caret overlay instead, so the in-raster caret is made
 *  transparent. Skipped on older libs (native caret stays visible). */
const HIDE_CARET_CSS = "<style>input,textarea{caret-color:transparent}</style>";
function withCaretCss(html: string): string {
  if (!OsrDoc.caps.caretRect) return html;
  const i = html.lastIndexOf("</body>");
  return i >= 0 ? html.slice(0, i) + HIDE_CARET_CSS + html.slice(i) : html + HIDE_CARET_CSS;
}

interface DocGpuTextureBinding {
  /** Worker-owned alias handle — also the texPtr correlation value sent to
   *  the host. This is never the host's boxed texture handle. */
  ptr: number | bigint;
  /** Host-issued bind serial — raw handle values can be reused after free. */
  bind: number;
  /** Owning wrapper for the alias; destroy() releases only the worker's box. */
  tex: { destroy?: () => void };
  w: number;
  h: number;
}

interface DocState {
  doc: OsrDoc;
  scale: number;
  cssW: number;
  cssH: number;
  /** 0 = uncapped. Caps raster frequency for animating docs. */
  maxFps: number;
  lastFrame: number;
  /** SAB frame channel — bound while zero-copy delivery is working. */
  sab: SharedArrayBuffer | null;
  sabU32: Int32Array | null;
  sabDisabled: boolean;
  /** GPU-direct upload target — an owning wrap of the worker-owned texture
   *  alias sent in texBind, with the dims the host bound it at. Present ⇒
   *  emitFrame uploads straight to the GPU; absent ⇒ SAB/legacy emit.
   *  Dropped on view loss, write failure, or raster-dims mismatch (resize
   *  in flight) — each drop destroys the alias and re-arms the SAB channel
   *  so the host resumes its own uploads until the next texBind lands. */
  gpuTex: DocGpuTextureBinding | null;
  stats: { frames: number; resolveMs: number; paintMs: number; diffMs: number; bytes: number };
  statsLast: number;
  /** smoothWheel (PanelSpec): wheel deltas accumulate here and drain as
   *  eased per-tick steps in pump() instead of each event repainting an
   *  instant jump. Deltas/positions stay in doc CSS px (scale applied at
   *  dispatch); DOM sign convention (+y = scroll down). */
  smoothWheel: boolean;
  wheelRx: number;
  wheelRy: number;
  wheelX: number;
  wheelY: number;
  wheelMods?: string[];
  /** performance.now() of the last step — the ease is dt-based so the curve
   *  holds regardless of pump cadence. */
  wheelT: number;
  /** watchRects selectors — each is measured after every emitted frame and
   *  streamed to the host as "watched" when changed. The rects therefore
   *  describe the same doc state as the frame they follow — lockstep
   *  tracking for overlays composited above the panel. */
  watchSels: string[];
  /** JSON snapshot of the last-emitted watched rects (dedupe). */
  watchLast: string;
  /** Caret geometry last synchronized to the host — frames and caret
   *  messages both update it. "" means no active caret. */
  caretLast: string;
  /** Set after input/mutations that may have moved the caret; the pump
   *  emits a caret-only message when no frame carried the new geometry. */
  caretCheck: boolean;
  /** Set when DOM/focus/geometry state may have changed; drained once per
   *  pump by the accessibility extractor. */
  a11yDirty: boolean;
  /** JSON key of the last emitted accessibility tree (dedupe). */
  a11yLast: string;
}

// Bound-buffer header (u32 indices) — mirrors BoundBuf layout in lib.rs.
const H_SEQ = 0, H_X = 1, H_Y = 2, H_W = 3, H_H = 4, H_PW = 5, H_PH = 6, H_STRIDE = 8;

function freshStats() {
  return { frames: 0, resolveMs: 0, paintMs: 0, diffMs: 0, bytes: 0 };
}

/** The non-owning shared-device view the worker uses for GPU-direct
 *  uploads — a structural subset of platform-native's SharedDeviceView. */
export interface DocGpuView {
  queue: {
    writeTexture(dest: unknown, data: unknown, layout: unknown, size: unknown): void;
  };
  isValid(): boolean;
  detach(): void;
}

/** Render an encoded vello scene straight into a bound texture — the
 *  GPU-raster counterpart of writeTexture upload. Both pointers are raw
 *  shim handles (the platform lib's own registry); enc is the
 *  *const vello_encoding::Encoding OsrDoc.frameVello() just produced.
 *  The platform's vendored vello shader writes premultiplied RGBA, matching
 *  the CPU raster and the panel compositor. Returns 0 on success — anything
 *  else means the caller should fall back to the CPU raster path for the
 *  session. */
export type DocVelloRender = (
  devicePtr: number | bigint,
  texPtr: number | bigint,
  encPtr: number | bigint,
  encAbi: bigint,
  width: number,
  height: number,
) => number;

/** Test/injection seam for the GPU-direct path — the real implementation
 *  dynamic-imports @downdraft/platform-native on the first gpuAttach. */
export interface DocGpuHooks {
  attach(
    gpu: { devicePtr: number | bigint; instancePtr: number | bigint; queuePtr: number | bigint; generation: number },
    cells: SharedArrayBuffer,
  ): Promise<{
    view: DocGpuView;
    /** Wrap a worker-owned texture alias sent by the host. The returned
     *  object owns the alias handle and may destroy it when the bind drops. */
    importTexture(ptr: number | bigint, meta: { width: number; height: number; format: GPUTextureFormat; usage?: number }): { destroy?: () => void } | null;
    /** Present when the platform lib exports the fingerprinted
     *  wgpu_shim_vello_render handoff (both render + encoding_abi symbols). */
    velloRender?: DocVelloRender;
  } | null>;
}

export function createDocCore(emit: (m: WorkerToUi) => void, gpuHooks?: DocGpuHooks): {
  handle(m: UiToWorker): void;
  dispose(): void;
} {
  const docs = new Map<string, DocState>();
  let destroyed = false;

  // ── GPU-direct upload state ──
  // The shared-device view lives once per worker (all docs share it); each
  // doc owns the texture alias the host minted for it via texBind. platform-
  // native is an optional peer — attach lazily so non-native hosts never
  // resolve it.
  let gpuView: DocGpuView | null = null;
  let gpuDevicePtr: number | bigint = 0;
  let importGpuTexture:
    | ((ptr: number | bigint, meta: { width: number; height: number; format: GPUTextureFormat; usage?: number }) => { destroy?: () => void } | null)
    | null = null;
  /** wgpu_shim_vello_render bound at attach — GPU rasterization of the
   *  doc's encoded vello scene straight into the bound panel texture.
   *  Cleared permanently on the first non-zero render result: ABI drift
   *  and init failures don't heal within a session. */
  let velloRender: DocVelloRender | null = null;
  let gpuAttachInFlight: Promise<void> | null = null;
  let gpuDetachRequested = false;

  /** Accessibility extraction is opt-in from the host. Native hosts turn it
   *  on when a platform adapter exists; browser/test/local hosts leave it off
   *  so idle docs don't pay a full semantic-tree serialization every pump. */
  let a11yEnabled = false;

  /** Extract and emit a doc's full AccessKit snapshot when it changed. The
   *  cdylib has already serialized the tree once; stringify here is the
   *  semantic dedupe key (property order is stable because it originates in
   *  one serde JSON document). Node array order can vary with HashMap
   *  iteration, which may cause rare extra snapshots but never lost ones. */
  function emitA11yIfChanged(id: string, s: DocState): void {
    if (!a11yEnabled || !s.a11yDirty) return;
    s.a11yDirty = false;
    const tree = s.doc.accessibilityTree();
    if (!tree) return;
    const key = JSON.stringify(tree);
    if (key === s.a11yLast) return;
    s.a11yLast = key;
    emit({ type: "a11y", id, tree });
  }

  /** Drop a bound texture alias. The host's texture lifetime is independent,
   *  so texAck is purely bookkeeping that lets it repost a bind — destroy
   *  first, then ack, so the ack never precedes the last possible alias use. */
  function dropGpuTexture(id: string, s: DocState, ack = true): void {
    const g = s.gpuTex;
    if (!g) return;
    s.gpuTex = null;
    try { g.tex.destroy?.(); } catch { /* teardown best-effort */ }
    if (ack) emit({ type: "texAck", id, texPtr: g.ptr, bind: g.bind });
  }

  /** Release a transferred alias the worker can't use. The host has already
   *  given up ownership, so ignoring texBind without destroying it would leak
   *  the texture reference even though the host texture itself stays safe. */
  function discardTexBind(
    id: string,
    m: { texPtr: number | bigint; bind: number; w: number; h: number; format: string },
  ): void {
    try {
      importGpuTexture?.(m.texPtr, {
        width: m.w, height: m.h, format: m.format as GPUTextureFormat,
      })?.destroy?.();
    } catch { /* a failed import has no wrapper to destroy */ }
    emit({ type: "texAck", id, texPtr: m.texPtr, bind: m.bind });
  }

  /** Allocate + bind the doc's SAB frame channel; emits a bind message.
   *  The SAB doubles as the worker-local raster scratch in GPU-direct mode,
   *  so it is always bound — and the host must ALWAYS know the current
   *  buffer: it is the instant fallback whenever a GPU-direct write can't
   *  complete (dead view, dropped borrow, stale texture). */
  function bindSab(id: string, s: DocState): void {
    s.sab = null;
    s.sabU32 = null;
    if (typeof SharedArrayBuffer === "undefined") { s.sabDisabled = true; return; }
    const need = s.doc.bufNeeded();
    if (need <= 0) { s.sabDisabled = true; return; }
    const sab = new SharedArrayBuffer(need);
    if (!s.doc.bindFrameBuf(sab)) { s.sabDisabled = true; return; }
    s.sab = sab;
    s.sabU32 = new Int32Array(sab);
    emit({ type: "bind", id, buf: sab });
  }

  /** Measure every watched selector's first match and emit a "watched"
   *  message when anything moved. Called right after frame emits so the
   *  rects describe the raster just produced, and on watchRects arrival so
   *  the host gets an initial snapshot even with no repaint pending. */
  function emitWatchedRects(id: string, s: DocState): void {
    if (!s.watchSels.length) return;
    const rects: Record<string, { x: number; y: number; w: number; h: number } | null> = {};
    s.watchSels.forEach((sel) => {
      const n = s.doc.query(sel);
      rects[sel] = n ? s.doc.nodeRect(n) : null;
    });
    const j = JSON.stringify(rects);
    if (j === s.watchLast) return;
    s.watchLast = j;
    emit({ type: "watched", id, rects });
  }

  function caretKey(c: { x: number; y: number; w: number; h: number } | null): string {
    return c ? `${c.x},${c.y},${c.w},${c.h}` : "";
  }

  /** Read caret geometry for a raster frame and mark it synchronized. */
  function syncCaret(s: DocState): { x: number; y: number; w: number; h: number } | undefined {
    const c = s.doc.caretRect();
    s.caretLast = caretKey(c);
    return c ?? undefined;
  }

  /** Caret-only movement produces no pixel damage when the in-raster caret
   *  is transparent, so no frame is emitted for plain/word caret navigation.
   *  After input or smooth-wheel scrolling, mirror the geometry over its
   *  own channel — unless a frame in this same pump already carried it. */
  function emitCaretIfChanged(id: string, s: DocState): void {
    if (!s.caretCheck) return;
    s.caretCheck = false;
    const c = s.doc.caretRect();
    const key = caretKey(c);
    if (key === s.caretLast) return;
    s.caretLast = key;
    emit({ type: "caret", id, caret: c });
  }

  /** Emit a frame message describing what frame_into()/refresh_into() wrote.
   *  Banded writes emit one message per band — the union bbox of sparse
   *  changes (top readout + bottom status line) is nearly the whole doc,
   *  and the host uploads whatever the message rect says. */
  function emitSabFrame(id: string, s: DocState): void {
    const u = s.sabU32!;
    const seq = Atomics.load(u, H_SEQ);
    const bands = s.doc.frameBands?.() ?? null;
    if (bands && bands.length > 1) {
      bands.forEach((b) => {
        emit({
          type: "frame", id, seq,
          x: b.x, y: b.y, w: b.w, h: b.h,
          pw: u[H_PW], ph: u[H_PH], stride: u[H_STRIDE],
          caret: syncCaret(s),
        });
      });
      emitWatchedRects(id, s);
      return;
    }
    emit({
      type: "frame", id,
      seq,
      x: u[H_X], y: u[H_Y], w: u[H_W], h: u[H_H],
      pw: u[H_PW], ph: u[H_PH], stride: u[H_STRIDE],
      caret: syncCaret(s),
    });
    emitWatchedRects(id, s);
  }

  /**
   * Emit one raster — GPU-direct when this doc has a bound texture, the view
   * is live, and the raster dims still match the bound texture (a resize
   * resizes the doc before its texBind lands — writing would overrun and
   * wgpu drops the call silently). Anything else drops the alias and
   * re-arms the SAB channel so the host resumes its own uploads; the next
   * texBind restores GPU-direct.
   */
  function emitFrame(id: string, s: DocState): void {
    if (!s.sabU32) return;
    const g = s.gpuTex;
    const view = gpuView;
    if (g && view) {
      const u = s.sabU32;
      const x = u[H_X], y = u[H_Y], w = u[H_W], h = u[H_H];
      const pw = u[H_PW], ph = u[H_PH], stride = u[H_STRIDE];
      if (view.isValid() && pw === g.w && ph === g.h) {
        try {
          const bands = s.doc.frameBands?.() ?? null;
          const rects = bands && bands.length > 1 ? bands : [{ x, y, w, h }];
          rects.forEach((b) => {
            view.queue.writeTexture(
              { texture: g.tex, origin: [b.x, b.y, 0] },
              s.sab!,
              { offset: 64 + b.y * stride + b.x * 4, bytesPerRow: stride, rowsPerImage: b.h },
              { width: b.w, height: b.h, depthOrArrayLayers: 1 },
            );
          });
          rects.forEach((b) => {
            emit({ type: "frame", id, x: b.x, y: b.y, w: b.w, h: b.h, pw, ph, gpu: true, texPtr: g.ptr, bind: g.bind, caret: syncCaret(s) });
          });
          emitWatchedRects(id, s);
          return;
        } catch {
          // The view died between the check and the FFI call — fall through
          // to the drop below; it re-arms the host.
        }
      }
      // Dead view, failed write, or the raster no longer matches the bound
      // texture — drop the alias and re-arm SAB delivery.
      dropGpuTexture(id, s);
      if (s.sab) emit({ type: "bind", id, buf: s.sab, gpuFallback: true });
    }
    emitSabFrame(id, s);
  }

  /** Fold the last raster's timings into the per-doc accumulator. */
  function collectStats(s: DocState, rectBytes: number): void {
    const st = s.doc.lastStats();
    if (!st) return;
    s.stats.frames++;
    s.stats.resolveMs += st.resolveMs;
    s.stats.paintMs += st.paintMs;
    s.stats.diffMs += st.diffMs;
    s.stats.bytes += rectBytes;
  }

  function emitStats(now: number): void {
    for (const [id, s] of docs.entries()) {
      if (now - s.statsLast < 1000 || s.stats.frames === 0) continue;
      emit({ type: "stats", id, ...s.stats });
      s.stats = freshStats();
      s.statsLast = now;
    }
  }

  // Smooth-wheel ease: fraction of the remainder applied per elapsed ms.
  // τ≈26ms → ~46% per 16ms tick, ~95% drained in ~75ms — the scroll reads
  // as a quick settle, not a delayed ramp (45ms τ left the position ~τ·rate
  // behind a continuous gesture, which felt like input lag).
  // The floor scales with backlog: small residues stay gentle while a
  // back-to-back detent/flick backlog drains at up to 50%/tick instead of
  // trailing the user's input. Dispatching real wheel events keeps Blitz's
  // hit-testing, scroll chaining, scrollbar reveal, and scroll DOM events
  // intact.
  const WHEEL_TAU_MS = 26;
  const WHEEL_MIN_TICKS = 12;
  function stepWheel(s: DocState, now: number): void {
    const dt = Math.min(50, Math.max(1, now - s.wheelT));
    s.wheelT = now;
    const rem = Math.max(Math.abs(s.wheelRx), Math.abs(s.wheelRy));
    const f = Math.max(1 - Math.exp(-dt / WHEEL_TAU_MS), 1 / WHEEL_MIN_TICKS, Math.min(0.5, rem / 1200));
    // Snap the tail: a step below ~¾px/axis applies the whole residue instead
    // of asymptoting through invisible sub-pixel repaints.
    const dx = Math.abs(s.wheelRx) * f < 0.75 ? s.wheelRx : s.wheelRx * f;
    const dy = Math.abs(s.wheelRy) * f < 0.75 ? s.wheelRy : s.wheelRy * f;
    s.wheelRx -= dx;
    s.wheelRy -= dy;
    const k = s.scale;
    s.doc.wheel(s.wheelX * k, s.wheelY * k, dx * k, dy * k, s.wheelMods);
  }

  const trimIdleMs = Number(process.env.DD_OSR_TRIM_IDLE_MS ?? 30_000);
  let lastTrim = 0;
  function pump() {
    const now = performance.now();
    let anyPending = false;
    for (const [id, s] of docs.entries()) {
      if (s.smoothWheel && (s.wheelRx !== 0 || s.wheelRy !== 0)) {
        stepWheel(s, now);
        s.caretCheck = true;
      }
      const events = s.doc.pollEvents();
      if (events.length) {
        s.a11yDirty = true;
        emit({ type: "events", id, events });
      }
      if (!s.doc.pending()) { emitCaretIfChanged(id, s); continue; }
      anyPending = true;
      if (s.maxFps > 0 && now - s.lastFrame < 1000 / s.maxFps) { emitCaretIfChanged(id, s); continue; }
      if (s.sabU32) {
        // GPU raster — encode the doc into a vello scene and shade it on
        // the shared device, straight into the bound panel texture. This
        // skips the CPU shade, the SAB write and the writeTexture upload;
        // the SAB is marked stale doc-side and heals on the next CPU
        // raster (refreshInto / a forced full frame).
        const g = s.gpuTex;
        if (
          g && gpuView && velloRender
          && gpuView.isValid()
          && g.w === s.doc.width && g.h === s.doc.height
        ) {
          const enc = s.doc.frameVello();
          if (enc) {
            let rc = -1;
            try {
              rc = velloRender(gpuDevicePtr, g.ptr, enc, s.doc.velloEncAbi(), g.w, g.h);
            } catch { /* shim threw — same fallback as a nonzero rc */ }
            if (rc === 0) {
              s.lastFrame = now;
              collectStats(s, g.w * g.h * 4);
              const r = s.doc.frameRect();
              emit({
                type: "frame", id,
                x: r?.x ?? 0, y: r?.y ?? 0, w: r?.w ?? g.w, h: r?.h ?? g.h,
                pw: g.w, ph: g.h, gpu: true, texPtr: g.ptr, bind: g.bind,
                caret: syncCaret(s),
              });
              emitWatchedRects(id, s);
              emitCaretIfChanged(id, s);
              continue;
            }
            // Render failed — disable vello for the session and deliver
            // this frame through the CPU path: frameVello already consumed
            // the damage and marked the SAB stale, so refreshInto
            // re-rasters (full) and republishes the buffer.
            velloRender = null;
            if (s.doc.refreshInto() === 1) emitFrame(id, s);
            emitCaretIfChanged(id, s);
            continue;
          }
          emitCaretIfChanged(id, s);
          continue; // clean
        }
        const rc = s.doc.frameInto();
        if (rc === 1) {
          s.lastFrame = now;
          collectStats(s, s.sabU32[H_W] * s.sabU32[H_H] * 4);
          emitFrame(id, s);
        } else if (rc === -2) {
          // Doc grew past the bound buffer — regrow, then retry the frame
          // (the doc is still dirty, so frameInto rasters the full frame now;
          // refreshInto would only emit the retained — stale-size — pixels).
          bindSab(id, s);
          if (s.sabU32) {
            const rc2 = s.doc.frameInto();
            if (rc2 === 1) {
              s.lastFrame = now;
              collectStats(s, s.sabU32[H_W] * s.sabU32[H_H] * 4);
              emitFrame(id, s);
            }
          }
        } else if (rc === -3) {
          // Binding unsupported — drop the channel and fall to legacy below.
          s.sabDisabled = true;
          s.sab = null;
          s.sabU32 = null;
        }
        if (rc !== -3) { emitCaretIfChanged(id, s); continue; }
      }
      const pixels = s.doc.frame();
      if (!pixels) { emitCaretIfChanged(id, s); continue; }
      s.lastFrame = now;
      const rect = s.doc.frameRect();
      const pw = s.doc.width;
      const ph = s.doc.height;
      if (rect && (rect.w < pw || rect.h < ph)) {
        collectStats(s, rect.w * rect.h * 4);
        // Slice dirty rows into a tight buffer for a partial upload.
        const tight = new Uint8Array(rect.w * rect.h * 4);
        for (let r = 0; r < rect.h; r++) {
          const src = (rect.y + r) * pw * 4 + rect.x * 4;
          tight.set(pixels.subarray(src, src + rect.w * 4), r * rect.w * 4);
        }
        emit({ type: "frame", id, x: rect.x, y: rect.y, w: rect.w, h: rect.h, pw, ph, pixels: tight.buffer, caret: syncCaret(s) });
        emitWatchedRects(id, s);
      } else {
        collectStats(s, pw * ph * 4);
        const copy = pixels.slice();
        emit({ type: "frame", id, x: 0, y: 0, w: pw, h: ph, pw, ph, pixels: copy.buffer as ArrayBuffer, caret: syncCaret(s) });
        emitWatchedRects(id, s);
      }
      emitCaretIfChanged(id, s);
    }
    if (a11yEnabled) {
      for (const [id, s] of docs.entries()) {
        // A raster emitted during this pump means layout/geometry may have
        // changed even when no DOM event was produced (notably CSS animation).
        if (s.lastFrame === now) s.a11yDirty = true;
        emitA11yIfChanged(id, s);
      }
    }
    if (!anyPending && trimIdleMs > 0 && now - lastTrim >= trimIdleMs) {
      lastTrim = now;
      OsrDoc.trimMemory();
    }
    emitStats(now);
  }

  function handle(m: UiToWorker) {
    if (destroyed) return;
    try {
      switch (m.type) {
        case "create": {
          const old = docs.get(m.id);
          if (old) dropGpuTexture(m.id, old);
          old?.doc.destroy();
          if (/float\s*:/.test(m.html)) emit({ type: "error", id: m.id, message: "CSS float hangs Blitz layout — use flex instead" });
          const doc = OsrDoc.create(m.cssW * m.scale, m.cssH * m.scale, m.scale, withCaretCss(m.html));
          if (!doc) { emit({ type: "error", id: m.id, message: osrLoadError() ?? "OsrDoc.create failed" }); return; }
          const s: DocState = {
            doc, scale: m.scale, cssW: m.cssW, cssH: m.cssH,
            maxFps: m.maxFps ?? 0, lastFrame: -1e9,
            sab: null, sabU32: null, sabDisabled: false, gpuTex: null,
            smoothWheel: m.smoothWheel === true,
            wheelRx: 0, wheelRy: 0, wheelX: 0, wheelY: 0, wheelT: 0,
            watchSels: [], watchLast: "",
            caretLast: "", caretCheck: true,
            a11yDirty: true, a11yLast: "",
            stats: freshStats(), statsLast: 0,
          };
          docs.set(m.id, s);
          bindSab(m.id, s);
          break;
        }
        case "fps": {
          const s = docs.get(m.id);
          if (s) s.maxFps = m.maxFps;
          break;
        }
        case "setHtml": {
          if (/float\s*:/.test(m.html)) emit({ type: "error", id: m.id, message: "CSS float hangs Blitz layout — use flex instead" });
          const s = docs.get(m.id);
          if (!s) break;
          // Drop any in-flight smooth-wheel drain — its remainder belongs to
          // the document being replaced.
          s.wheelRx = s.wheelRy = 0;
          s.doc.setHtml(withCaretCss(m.html));
          break;
        }
        case "resize": {
          const s = docs.get(m.id);
          if (s) {
            s.doc.resize(m.cssW * m.scale, m.cssH * m.scale, m.scale);
            s.scale = m.scale; s.cssW = m.cssW; s.cssH = m.cssH;
            if (s.sabU32 && !s.sabDisabled) bindSab(m.id, s); // regrow to the new frame size
          }
          break;
        }
        case "refresh": {
          // Host saw a torn seqlock read — re-emit the current pixels.
          const s = docs.get(m.id);
          if (s?.sabU32 && s.doc.refreshInto() === 1) emitFrame(m.id, s);
          break;
        }
        case "gpuAttach": {
          // Attach a non-owning view of the host's wgpu device so the worker
          // uploads straight into panel textures — the main thread stops
          // paying the queue.writeTexture cost per frame. Optional peer:
          // any failure keeps the SAB path.
          const attach = gpuHooks
            ? () => gpuHooks.attach(m.gpu, m.cells)
            : () => Promise.all([
              import("@downdraft/platform-native/gpu/shared-device"),
              import("@downdraft/platform-native/gpu/borrow"),
              import("@downdraft/platform-native/gpu/wgpu-ffi"),
            ]).then(([sd, br, wf]) => {
              const view = sd.attachSharedDevice(m.gpu, m.cells);
              const vello = wf.loadWgpuVello();
              return view
                ? {
                    view: view as unknown as DocGpuView,
                    importTexture: br.importGpuTexture,
                    velloRender: vello
                      ? (
                          devicePtr: number | bigint,
                          texPtr: number | bigint,
                          encPtr: number | bigint,
                          encAbi: bigint,
                          w: number,
                          h: number,
                        ) =>
                          vello.wgpu_shim_vello_render(
                            devicePtr, texPtr, encPtr, encAbi, w, h, 0,
                          ) as number
                      : undefined,
                  }
                : null;
            });
          const pending = Promise.resolve()
            .then(attach)
            .then((res) => {
              gpuAttachInFlight = null;
              if (destroyed || gpuDetachRequested) {
                try { res?.view.detach(); } catch { /* best-effort */ }
                emit({ type: "gpuReady", ok: false });
                return;
              }
              gpuView = res?.view ?? null;
              gpuDevicePtr = res ? m.gpu.devicePtr : 0;
              importGpuTexture = res?.importTexture ?? null;
              velloRender = res?.velloRender ?? null;
              emit({ type: "gpuReady", ok: !!res });
            })
            .catch(() => {
              gpuAttachInFlight = null;
              emit({ type: "gpuReady", ok: false });
            });
          gpuAttachInFlight = pending;
          break;
        }
        case "gpuDetach": {
          gpuDetachRequested = true;
          const detach = () => {
            for (const [id, s] of docs.entries()) dropGpuTexture(id, s);
            gpuView?.detach();
            gpuView = null;
            importGpuTexture = null;
            velloRender = null;
            gpuDevicePtr = 0;
            emit({ type: "gpuDetached" });
          };
          if (gpuAttachInFlight) void gpuAttachInFlight.then(detach);
          else detach();
          break;
        }
        case "texBind": {
          // Bind this doc's worker-owned texture alias. The host cloned its
          // panel texture before posting, so accepting the bind is only a
          // bookkeeping/ownership operation — no host handle lifetime race.
          const s = docs.get(m.id);
          if (!s) { discardTexBind(m.id, m); break; }
          // A true duplicate reposts the same bind serial; it is already
          // owned here and must not be destroyed as a stale replacement.
          if (s.gpuTex && s.gpuTex.bind === m.bind) break;
          // No SAB scratch means frameInto can't raster, and without the
          // shared-device view the alias can never be written. Release the
          // transferred ownership and tell the host the bind was rejected.
          if (!s.sabU32 || !gpuView || !importGpuTexture) {
            discardTexBind(m.id, m);
            break;
          }
          try {
            const tex = importGpuTexture(m.texPtr, {
              width: m.w, height: m.h, format: m.format as GPUTextureFormat,
            });
            if (!tex) throw new Error("texture alias import returned null");
            dropGpuTexture(m.id, s);
            s.gpuTex = { ptr: m.texPtr, bind: m.bind, w: m.w, h: m.h, tex };
            // Push the retained pixels into the fresh texture so the panel
            // doesn't blank while waiting for the next repaint.
            if (s.sabU32 && s.doc.refreshInto() === 1) emitFrame(m.id, s);
          } catch {
            dropGpuTexture(m.id, s, false);
            // Import failed — the host believes we're bound, so re-arm the
            // SAB channel or the panel goes black.
            if (s.sab) emit({ type: "bind", id: m.id, buf: s.sab, gpuFallback: true });
          }
          break;
        }
        case "accessibility": {
          a11yEnabled = m.enabled;
          if (a11yEnabled) {
            docs.forEach((s) => { s.a11yDirty = true; });
          } else {
            docs.forEach((s) => { s.a11yLast = ""; });
          }
          break;
        }
        case "profilingAttach": {
          // Engine profiling — claim a slot on the shared ProfilingSAB.
          // Docs do no storage I/O, so no storage instrumentation is needed.
          void import("@downdraft/engine/profiling")
            .then((p) => p.attachProfilingSAB(m.sab, {
              workerTag: m.workerTag,
              layout: m.layout,
            }))
            .catch(() => { /* profiling unavailable — fine */ });
          break;
        }
        case "destroy": {
          const s = docs.get(m.id);
          if (s) dropGpuTexture(m.id, s);
          s?.doc.destroy();
          docs.delete(m.id);
          break;
        }
        case "resource": registerOsrResource(m.url, new Uint8Array(m.bytes)); break;
        case "input": {
          const s = docs.get(m.id);
          if (!s) break;
          const { msg } = m;
          const k = s.scale;
          switch (msg.kind) {
            case "move": s.doc.pointerMove(msg.x * k, msg.y * k, msg.mods); break;
            case "down":
              // A press interrupts any in-flight wheel scroll (mirrors
              // Blitz's interrupt_animation semantics for user input).
              s.wheelRx = 0; s.wheelRy = 0;
              s.doc.pointerDown(msg.x * k, msg.y * k, msg.button, msg.mods);
              break;
            case "up": s.doc.pointerUp(msg.x * k, msg.y * k, msg.button, msg.mods); break;
            case "wheel": {
              // Non-finite deltas/coords must never reach the native scroll
              // path — a NaN scroll offset wedges the doc's raster loop
              // permanently (clamp passes NaN through on every re-scroll).
              // The backlog also self-heals: +Inf and -Inf deltas summed
              // to NaN must not propagate into the drain.
              if (!Number.isFinite(msg.x) || !Number.isFinite(msg.y) ||
                  !Number.isFinite(msg.deltaX) || !Number.isFinite(msg.deltaY)) break;
              if (!Number.isFinite(s.wheelRx)) s.wheelRx = 0;
              if (!Number.isFinite(s.wheelRy)) s.wheelRy = 0;
              if (s.smoothWheel) {
                // A fresh gesture back-dates wheelT so the first step
                // applies ~68% of the detent — and dispatch it NOW instead
                // of waiting for the next 16ms pump tick, so first-response
                // latency is ~0ms rather than up to a frame of dead time.
                if (s.wheelRx === 0 && s.wheelRy === 0) s.wheelT = performance.now() - 30;
                s.wheelRx += msg.deltaX;
                s.wheelRy += msg.deltaY;
                s.wheelX = msg.x;
                s.wheelY = msg.y;
                s.wheelMods = msg.mods;
                stepWheel(s, performance.now());
              } else {
                s.doc.wheel(msg.x * k, msg.y * k, msg.deltaX * k, msg.deltaY * k, msg.mods);
              }
              break;
            }
            case "key": s.doc.key(msg.down, msg.key, msg.code, msg.text, msg.mods); break;
            case "imeCommit": s.doc.imeCommit(msg.text); break;
            case "imePreedit":
              s.doc.imePreedit(msg.text, msg.cursorStart ?? undefined, msg.cursorEnd ?? undefined);
              break;
            case "imeDisabled": s.doc.imeDisabled(); break;
          }
          break;
        }
        case "mutate": {
          const s = docs.get(m.id);
          if (!s) break;
          m.ops.forEach((op) => {
            const node = op.node ?? (op.sel ? s.doc.query(op.sel) : 0);
            // Selector miss / stale node → skip rather than feed the FFI an
            // invalid slotmap key (the Rust side guards too, but this avoids
            // a pointless call). focus(0) is legal — it blurs.
            if (node === 0 && op.op !== "focus") return;
            if (op.op === "text") s.doc.setText(node, op.text);
            else if (op.op === "attr") s.doc.setAttr(node, op.name, op.value);
            else if (op.op === "rattr") s.doc.removeAttr(node, op.name);
            else if (op.op === "style") s.doc.setStyle(node, op.prop, op.value);
            else if (op.op === "innerHtml") s.doc.setInnerHtml(node, op.html);
            else if (op.op === "appendHtml") s.doc.appendHtml(node, op.html);
            else if (op.op === "trimChildren") s.doc.trimChildren(node, op.keep);
            else if (op.op === "focus") s.doc.focus(node);
            else if (op.op === "scrollIntoView") {
              s.doc.scrollIntoView(node, { smooth: op.smooth, vertical: op.vertical, horizontal: op.horizontal });
            }
            else if (op.op === "scrollTo") s.doc.scrollTo(node, op.x, op.y, op.smooth);
            else if (op.op === "click") {
              const r = s.doc.nodeRect(node);
              if (r) {
                const k = s.scale;
                const cx = (r.x + r.w / 2) * k, cy = (r.y + r.h / 2) * k;
                s.doc.pointerMove(cx, cy);
                s.doc.pointerDown(cx, cy, "left");
                s.doc.pointerUp(cx, cy, "left");
              }
            }
          });
          break;
        }
        case "queryAll": {
          const s = docs.get(m.id);
          emit({ type: "nodes", reqId: m.reqId, nodes: s ? s.doc.queryAll(m.sel) : [] });
          break;
        }
        case "getRects": {
          const s = docs.get(m.id);
          emit({
            type: "rects", reqId: m.reqId,
            rects: s ? m.nodes.map((n) => s.doc.nodeRect(n)) : m.nodes.map(() => null),
          });
          break;
        }
        case "getFocused": {
          const s = docs.get(m.id);
          emit({ type: "focused", reqId: m.reqId, node: s ? s.doc.focusedNode() : 0 });
          break;
        }
        case "navSnapshot": {
          const s = docs.get(m.id);
          if (!s) { emit({ type: "navNodes", reqId: m.reqId, nodes: [] }); break; }
          const nodes = s.doc.queryAll(m.sel).map((n) => ({
            node: n,
            rect: s.doc.nodeRect(n),
            zone: (() => {
              const z = s.doc.closest(n, "[data-nav-zone]");
              return z ? s.doc.getAttr(z, "data-nav-zone") : null;
            })(),
            disabled:
              s.doc.getAttr(n, "data-disabled") === "true"
              || s.doc.getAttr(n, "disabled") !== null
              || s.doc.getAttr(n, "aria-disabled") === "true",
            editable: s.doc.getAttr(n, "value") !== null,
          }));
          emit({ type: "navNodes", reqId: m.reqId, nodes });
          break;
        }
        case "watchRects": {
          const s = docs.get(m.id);
          if (!s) break;
          s.watchSels = m.sels;
          s.watchLast = "";
          emitWatchedRects(m.id, s);
          break;
        }
        case "getAttr": {
          const s = docs.get(m.id);
          if (!s) { emit({ type: "attr", reqId: m.reqId, value: null }); break; }
          const node = m.node ?? (m.sel ? s.doc.query(m.sel) : 0);
          emit({ type: "attr", reqId: m.reqId, value: node ? s.doc.getAttr(node, m.name) : null });
          break;
        }
        case "getRect": {
          const s = docs.get(m.id);
          if (!s) { emit({ type: "rect", reqId: m.reqId, rect: null }); break; }
          const node = m.node ?? (m.sel ? s.doc.query(m.sel) : 0);
          emit({ type: "rect", reqId: m.reqId, rect: node ? s.doc.nodeRect(node) : null });
          break;
        }
      }
    } catch (err) {
      emit({ type: "error", message: `${m.type}${"id" in m ? ` ${(m as { id?: string }).id}` : ""}: ${String(err)}` });
    }
    if (m.type === "input" || m.type === "mutate" || m.type === "setHtml" || m.type === "resize" || m.type === "create") {
      const s = docs.get(m.id);
      if (s) s.caretCheck = true;
      // Input-driven semantic changes are already covered by their DOM events
      // or by the frame they produce; marking raw input dirty here would
      // serialize the whole accessibility tree for every pointermove.
      if (s && m.type !== "input") s.a11yDirty = true;
    }
    pump();
  }

  // Continuous pump for animating docs (CSS transitions/animations keep
  // pending() true). ~60Hz tick; pending() keeps it free when idle.
  const timer = setInterval(pump, 16);

  // DD_OSR_MEMSTATS_MS=<ms>: dev telemetry — per-doc memory census (DOM
  // nodes, retained raster buffers, glibc arena totals) to the console on
  // the given cadence. Pairs with ANABLEPS_HEAPLOG-style heap logs.
  const memStatsMs = Number(process.env.DD_OSR_MEMSTATS_MS || 0);
  const memStatsTimer = memStatsMs > 0
    ? setInterval(() => {
      docs.forEach((s, id) => {
        const st = s.doc.memoryStats();
        if (st) process.stdout.write(`[osr-mem] ${id} ${JSON.stringify(st)}\n`);
      });
    }, memStatsMs)
    : null;
  memStatsTimer?.unref?.();

  emit({ type: "ready", caps: { incrementalDom: OsrDoc.caps.incrementalDom, caretRect: OsrDoc.caps.caretRect, accessibility: OsrDoc.caps.accessibility, ime: OsrDoc.caps.ime } });

  return {
    handle,
    dispose() {
      destroyed = true;
      gpuDetachRequested = true;
      clearInterval(timer);
      if (memStatsTimer) clearInterval(memStatsTimer);
      for (const [id, s] of docs.entries()) {
        dropGpuTexture(id, s, false);
        s.doc.destroy();
      }
      gpuView?.detach();
      gpuView = null;
      docs.clear();
    },
  };
}
