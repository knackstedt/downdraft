// ============================================================================
// host.ts — HtmlUiHost: main-thread owner of the html-ui system.
//
// Owns the doc backend (worker or local fallback), per-panel GPU textures,
// dirty-rect uploads, event dispatch, and input routing. Compositing itself is
// done by PanelBlitPass via the compositor object exposed by `compositor`.
// ============================================================================

import type { OsrDomEvent } from "@downdraft/engine/libraries/blitz-ui/native-osr-ffi";
import type { InputEventControl, RendererInputBus } from "@downdraft/engine/module/renderer-module";
import { getHostCapabilities, getNativeHost } from "@downdraft/engine/platform/runtime";
import { createLogger } from "@downdraft/engine/util/logger";
import { untrackedTimeout } from "@downdraft/engine/util/session-timer";
import { AccessibilityBridge, type AccessibilityAction, type AccessibilityGeometry } from "./accessibility-bridge";
import { PanelBlitPass, type CompositePanel } from "./composite";
import { createLocalBackend, createWorkerBackend, type DocBackend } from "./doc-backend";
import type { DocInputMsg, DocMutation, NavNodeInfo, UiPointerMsg, WorkerToUi } from "./protocol";

const log = createLogger("info");

export interface PanelRect { x: number; y: number; w: number; h: number }

export interface PanelSpec {
  /** Stable id — defaults to `panel-N`. */
  id?: string;
  /** Screen-space rect in input space (backing-buffer px — the space
   *  NativeWindow.mapX/Y emits and hit-testing/compositing share; divide by
   *  the surface zoom for logical size). */
  rect: PanelRect;
  /** Doc layout height when it differs from `rect.h` — the panel then
   *  displays a `src` sub-region of a taller texture (scrollable views that
   *  scroll via `setSrcRect` without any doc repaint). */
  docH?: number;
  /** Doc layout width when it differs from rect.w (a doc wider than its
   *  display box — e.g. a feed chart rasterized one sample-slot past the
   *  right edge so `setSrcRect` can slide the newest slot in). */
  docW?: number;
  /** Paint order — higher draws later (on top). Default: insertion order. */
  z?: number;
  /** Supersample factor (raster size = rect * scale). Default 2 — crisper text. */
  scale?: number;
  /** UI zoom — the doc is laid out at `rect/zoom` CSS px so everything renders
   *  `zoom`× larger on screen. `scale` stays relative to display px: pair
   *  `zoom` with `scale:1` for a native-res raster (hardest edges) or the
   *  default `scale:2` for supersampled text. Doc-space coords (events,
   *  getRect, navSnapshot) stay in layout CSS px — multiply by `zoom` for
   *  display px. Pointer input is converted automatically. Default 1. */
  zoom?: number;
  /** Surface-fit: the rect always covers the whole surface and zoom tracks
   *  the live display scale factor — the fullscreen-panel case that
   *  otherwise needs every app to re-derive buffer-px rects + zoom on each
   *  resize. Getting that math wrong across monitors with different scale
   *  factors leaves the quad covering only part of the surface — a black
   *  border on the bottom/right edges. The compositor quad follows every
   *  surface resize immediately (the current texture stretches for the
   *  in-between frames); the doc re-layout + texture realloc — the
   *  expensive half — is trailing-edge debounced by `debounceMs` (default
   *  0). Manual setRect calls on a fit panel are overwritten by the next
   *  surface resize. */
  fit?: boolean | { debounceMs?: number };
  /** Raster-rate cap for animating docs (0 = uncapped). Static docs repaint on demand regardless. */
  maxFps?: number;
  /** Ease wheel deltas out at frame cadence instead of applying each detent
   *  as an instant jump — scrolling animates smoothly and repaints stay at
   *  one per pump tick regardless of input rate. Default false. */
  smoothWheel?: boolean;
  /** Initial markup (or `vdom` rendered beforehand by the caller). */
  html: string;
  /** When false the panel never receives pointer input and `panelAt` skips
   *  it — overlay/cursor/HUD layers that must not eat clicks. Default true. */
  interactive?: boolean;
  /** Wheel interception — called when a wheel event targets this panel,
   *  BEFORE the doc sees it, in panel-local CSS px (deltas already
   *  zoom-divided). Return true to consume: the event never reaches the doc
   *  (no internal scroll, no scrollbar animation) — the caller scrolls via
   *  `setSrcRect` instead, which is repaint-free. This is the texture-window
   *  scroll path for `docH` panels. */
  onWheel?: (e: { x: number; y: number; deltaX: number; deltaY: number; mods: string[] }) => boolean | void;
  /** Per-panel DOM event hook — receives events whose target is in this doc. */
  onEvent?: (ev: OsrDomEvent) => void;
}

export type PanelEventHandler = (ev: OsrDomEvent) => void;
export type PanelActionHandler = (data: Record<string, string>, ev: OsrDomEvent) => void;

/** Tuning for the host's opt-in Ctrl+= / Ctrl+- / Ctrl+0 app-zoom keys —
 *  a shared UI-zoom factor multiplied on top of every panel's `zoom`. */
export interface UiZoomKeysOptions {
  /** Multiplicative step per keypress (must be > 1). Default 1.25. */
  step?: number;
  /** Zoom clamps. Defaults 0.25 / 4. */
  min?: number;
  max?: number;
  /** Ctrl+0 reset target. Default 1. */
  reset?: number;
  /** Starting zoom (restore a persisted value). Default `reset`. */
  initial?: number;
}

export interface A11yNodeMeta {
  role: string;
  scrollX: number;
  scrollY: number;
  width: number;
  height: number;
}

interface Panel {
  id: string;
  spec: PanelSpec;
  rect: PanelRect;
  z: number;
  /** Raster px per display px (PanelSpec.scale). */
  scale: number;
  /** Display px per CSS px (PanelSpec.zoom). */
  zoom: number;
  /** Doc layout height when it differs from rect.h (scrollable texture). */
  docH: number | null;
  /** Doc layout width when it differs from rect.w (offscreen feed slot). */
  docW: number | null;
  /** Texture sub-region in texel px — displayed at `rect` (GPU scroll). */
  src: { x: number; y: number; w: number; h: number } | null;
  texture: GPUTexture | null;
  texW: number;
  texH: number;
  ubo: GPUBuffer | null;
  bindGroup: GPUBindGroup | null;
  handlers: Set<PanelEventHandler>;
  /** True while an editable element (<input>/<textarea>) holds DOM focus. */
  editing: boolean;
  /** Latest caret rect in doc CSS px (attached to every frame message when
   *  the cdylib supports it); the compositor draws the animated caret. */
  caret: { x: number; y: number; w: number; h: number } | null;
  /** Compositor-side sprite — a crop of the panel's own raster drawn at an
   *  arbitrary doc position (drag ghosts). Pure host state: updates cost a
   *  dirty mark, never a worker roundtrip or repaint. */
  sprite: UiPanelSprite | null;
  /** Sprite draw resources — must NOT alias p.ubo/p.bindGroup: blit.render
   *  writes each entry's uniforms into its ubo via queue.writeBuffer, which
   *  lands on the queue timeline before the pass executes, so a shared ubo
   *  would make EVERY entry in the draw list see the last-written values. */
  spriteUbo: GPUBuffer | null;
  spriteBg: GPUBindGroup | null;
  spriteBgTex: GPUTexture | null;
  /** Latest watchRects results (doc CSS px), streamed with each frame —
   *  overlays read these synchronously for zero-lag lockstep tracking. */
  trackedRects: Record<string, { x: number; y: number; w: number; h: number } | null>;
  /** Bound SAB frame channel — frames arrive as headers, pixels stay shared. */
  sab: SharedArrayBuffer | null;
  sabI32: Int32Array | null;
  /** Seq of the buffer state at the last SAB upload + the rect it covered.
   *  Dedupes poll uploads and stale "frame" messages: a message is a no-op
   *  when a newer-or-equal upload already covered its rect. */
  lastSeq: number;
  lastRect: { x: number; y: number; w: number; h: number } | null;
  /** True once the worker has demonstrably written the CURRENT texture —
   *  set when a gpu:true frame's texPtr matches the displayed texture, and
   *  cleared on SAB fallback (gpuFallback bind) or a stale-target frame.
   *  While false the host uploads SAB frames itself — the doc's raster
   *  scratch SAB is always current, so fallback needs no negotiation. */
  gpuBound: boolean;
  /** The worker-owned texture-alias handle the worker is confirmed to be
   *  writing. Aliases share the panel texture's GPU storage but have an
   *  independent lifetime, so this never keeps the host texture alive. */
  boundPtr: bigint | null;
  /** Bind serial belonging to boundPtr — raw handles can be reused after
   *  the worker frees an alias, so ptr equality alone is not proof. */
  boundBindSerial: number | null;
  /** The worker-owned alias handle of the last texBind posted — suppresses
   *  duplicate posts and identifies the live target in gpu:true frames. */
  postedBindPtr: bigint | null;
  /** Serial of the last texBind posted. */
  postedBindSerial: number | null;
  /** Host texture handle whose alias is postedBindPtr. Cloning happens only
   *  when this changes — the serial, not the reusable raw handle, is the
   *  cross-thread correlation token. */
  postedBindSrcPtr: bigint | null;
  /** Surface-fit tracking (PanelSpec.fit) + the trailing-edge relayout
   *  timer — fit panels follow surface resizes via setSurfaceSize. */
  fit: boolean;
  fitDebounceMs: number;
  fitTimer: ReturnType<typeof setTimeout> | null;
  /** Last accessibility snapshot node metadata — action dispatch needs the
   *  input kind and current scroll offsets/viewport sizes. */
  a11yNodes: Map<number, A11yNodeMeta>;
}

const UI_TRACE = typeof process !== "undefined" && !!process.env?.DD_UI_TRACE;

/** Per-doc raster/upload stats — surfaced on globalThis.__ddUiStats. */
export interface UiDocStats {
  frames: number;
  resolveMs: number;
  paintMs: number;
  diffMs: number;
  bytes: number;
  at: number;
}

/** A compositor overlay cropped from the panel's own raster — e.g. a drag
 *  ghost that tracks the pointer without DOM writes. Doc CSS px space. */
export interface UiPanelSprite {
  /** Source rect in doc CSS px — the sub-image lifted out of the raster. */
  src: { x: number; y: number; w: number; h: number };
  /** Destination top-left in doc CSS px (same space as event x/y). */
  at: { x: number; y: number };
  /** Color/alpha multiplier applied while blitting — [1,1,1,0.85] reads
   *  "lifted" without a full re-style of the card. */
  modulate?: [number, number, number, number];
}

/** Texture-window rectangle in texel px. */
export interface UiSrcRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Axes texel-snapped by `setSrcRect`: `true`/`"xy"` snap both, `"x"` or
 *  `"y"` snap only that axis. Snapping rounds the origin and far edge. */
export type UiSrcRectSnap = boolean | "x" | "y" | "xy";

export interface UiSrcRectOptions {
  /** Texel-align the texture window for pixel-perfect text/UI scrolling.
   *  Defaults to `true` (both axes); use `"x"`/`"y"` to leave the other
   *  axis continuous, or `false` to disable snapping. */
  snap?: UiSrcRectSnap;
  /** Explicitly opt into fractional linear sampling for smooth subpixel
   *  motion. This opts out of the default texel snapping; fractional windows
   *  resample the raster and can make small text look corrupted. */
  fractional?: boolean;
}

function snappedSrcRect(src: UiSrcRect, snap: UiSrcRectSnap | undefined): UiSrcRect {
  if (!snap) return src;
  const sx = snap === true || snap === "x" || snap === "xy";
  const sy = snap === true || snap === "y" || snap === "xy";
  if (!sx && !sy) return src;
  const x = sx ? Math.round(src.x) : src.x;
  const y = sy ? Math.round(src.y) : src.y;
  return {
    x,
    y,
    w: sx ? Math.max(src.w > 0 ? 1 : 0, Math.round(src.x + src.w) - x) : src.w,
    h: sy ? Math.max(src.h > 0 ? 1 : 0, Math.round(src.y + src.h) - y) : src.h,
  };
}

export interface UiPanelHandle {
  readonly id: string;
  /** Current screen-space rect (input/backing-buffer px) — a snapshot copy. */
  readonly rect: PanelRect;
  setHtml(html: string): void;
  setText(target: number | string, text: string): void;
  setAttr(target: number | string, name: string, value: string): void;
  removeAttr(target: number | string, name: string): void;
  setStyle(target: number | string, prop: string, value: string): void;
  setInnerHtml(target: number | string, html: string): void;
  /** Append parsed HTML as the node's last children (`innerHTML +=`) —
   *  existing children survive. No-op when the cdylib predates
   *  dd_osr_append_html — check `HtmlUiHost.docCaps.incrementalDom`. */
  appendHtml(target: number | string, html: string): void;
  /** Drop all but the last `keep` children of `target`. */
  trimChildren(target: number | string, keep: number): void;
  /** Apply multiple DOM mutations in one backend pass — a single relayout. */
  mutate(ops: DocMutation[]): void;
  focus(target?: number | string): void;
  setMaxFps(maxFps: number): void;
  /** Move/resize the screen rect; `zoom` updates the doc layout scale at
   *  the same time — pass the live surface zoom so panels mounted before
   *  the display's real scaleFactor arrives (the start-up scale reads 1 on
   *  fractional-scaling desktops until the compositor's first report)
   *  converge instead of keeping the stale mount-time doc size. */
  setRect(rect: PanelRect, zoom?: number): void;
  /** Resize the doc's layout height without moving the display rect —
   *  pair with `setSrcRect` for scroll views rasterized at full content
   *  height. */
  setDocHeight(h: number): void;
  /** Resize the doc's layout width without moving the display rect —
   *  pair with `setSrcRect` for feed charts rasterized one slot wide. */
  setDocWidth(w: number): void;
  /** Set the texture sub-region (texel px) drawn at `rect`, or null for the
   *  full texture. Pure compositor state — no doc repaint, so this is the
   *  cheap per-frame scroll path. Windows texel-snap by default so text/UI
   *  stay pixel-aligned; pass `fractional` (or a per-axis `snap`) only when
   *  smooth subpixel sampling is intentional. */
  setSrcRect(src: UiSrcRect | null, opts?: UiSrcRectOptions): void;
  /** Lift a doc-space sub-rect of the panel's raster into a compositor
   *  overlay at `at` (doc CSS px). Draws above the panel on the next frame;
   *  each call is a dirty mark only — pointer-rate updates are free.
   *  Pass null to clear (drag end / cancel). */
  setSprite(sprite: UiPanelSprite | null): void;
  setZ(z: number): void;
  /** Toggle pointer-input eligibility at runtime — `panelAt` skips
   *  non-interactive panels. HUD strips use this to stop eating clicks
   *  while the app holds pointer lock. */
  setInteractive(on: boolean): void;
  onEvent(fn: PanelEventHandler): () => void;
  getAttr(target: number | string, name: string): Promise<string | null>;
  /** Border-box rect in panel-local CSS px (same space as event x/y). */
  getRect(target: number | string): Promise<{ x: number; y: number; w: number; h: number } | null>;
  /** CSS selector → all matching node handles (re-query after structural edits). */
  queryAll(selector: string): Promise<number[]>;
  /** Batched rect lookup for a node set — one backend roundtrip. */
  getRects(nodes: number[]): Promise<({ x: number; y: number; w: number; h: number } | null)[]>;
  /** Currently-focused node handle (0 = none). */
  focusedNode(): Promise<number>;
  /** Watch selectors: the backend re-measures each first match after every
   *  emitted frame and streams changes — synchronous reads via trackedRect
   *  with zero roundtrip lag, in lockstep with the raster. */
  watchRects(sels: string[]): void;
  /** Latest watched rect for `sel` in doc CSS px — null when unmatched or
   *  before the first "watched" emission lands. */
  trackedRect(sel: string): { x: number; y: number; w: number; h: number } | null;
  /** Scroll the doc so `target` is visible. */
  scrollIntoView(target: number | string, opts?: { smooth?: boolean; vertical?: "start" | "center" | "end" | "nearest"; horizontal?: "start" | "center" | "end" | "nearest" }): void;
  /** Scroll a scroll-container node to absolute offsets — reaches nested
   *  scrollports (scrollIntoView only moves the root viewport). */
  scrollTo(target: number | string, x: number, y: number, smooth?: boolean): void;
  /** Snapshot every node matching `sel` with rect/zone/disabled/editable —
   *  the nav engine's focusable enumeration. */
  navSnapshot(selector: string): Promise<NavNodeInfo[]>;
  /** Synthetic click on a node (real pointer down/up at its rect center). */
  click(target: number | string): void;
  /** Inject a key event into the doc (OSK/virtual-keyboard path).
   *  `key`/`code` are W3C UI-Events strings; `text` inserts into inputs. */
  sendKey(down: boolean, key: string, opts?: { code?: string; text?: string; mods?: string[] }): void;
  /** Inject a pointer event in panel-local CSS px (virtual-cursor path).
   *  Move messages are coalesced like real pointer input. */
  sendPointer(msg: UiPointerMsg): void;
  dispose(): void;
}

export interface A11yActionTranslation {
  ops: DocMutation[];
  /** AccessKit focus requests also make this panel the host's key-route owner. */
  focusPanel?: boolean;
}

/** Pure AccessKit-action → html-ui mutation translation. Kept separate from
 *  HtmlUiHost so the semantics are testable without a GPU device; unsupported
 *  actions return null and intentionally no-op per AccessKit's contract. */
export function translateA11yAction(
  req: Pick<AccessibilityAction, "action" | "targetNode" | "data">,
  meta?: A11yNodeMeta,
): A11yActionTranslation | null {
  const node = req.targetNode;
  const actionString = (data: unknown): string | null => {
    if (!data || typeof data !== "object") return null;
    const rec = data as Record<string, unknown>;
    if (typeof rec.value === "string") return rec.value;
    if (typeof rec.numericValue === "number" && Number.isFinite(rec.numericValue)) return String(rec.numericValue);
    return null;
  };
  const actionPoint = (data: unknown, key: string): { x: number; y: number } | null => {
    if (!data || typeof data !== "object") return null;
    const v = (data as Record<string, unknown>)[key];
    if (!v || typeof v !== "object") return null;
    const x = Number((v as Record<string, unknown>).x);
    const y = Number((v as Record<string, unknown>).y);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  };
  switch (req.action) {
    case "click":
      return { ops: [{ op: "click", node }] };
    case "focus":
      return { ops: [{ op: "focus", node }], focusPanel: true };
    case "blur":
      return { ops: [{ op: "focus" }] };
    case "scrollIntoView": {
      const hint = req.data && typeof req.data === "object"
        ? (req.data as Record<string, unknown>).scrollHint
        : undefined;
      const vertical = hint === "topEdge" || hint === "topLeft" ? "start" as const
        : hint === "bottomEdge" || hint === "bottomRight" ? "end" as const
        : "nearest" as const;
      return { ops: [{ op: "scrollIntoView", node, vertical, horizontal: "nearest" }] };
    }
    case "scrollUp":
    case "scrollDown":
    case "scrollLeft":
    case "scrollRight": {
      if (!meta) return null;
      const dx = req.action === "scrollLeft" ? -1 : req.action === "scrollRight" ? 1 : 0;
      const dy = req.action === "scrollUp" ? -1 : req.action === "scrollDown" ? 1 : 0;
      // Platform scroll-direction actions do not carry a distance. Use the
      // conventional page-ish step (80% viewport, with a floor for tiny boxes);
      // the document mutation clamps at the real scroll range.
      const stepX = Math.max(32, meta.width * 0.8);
      const stepY = Math.max(32, meta.height * 0.8);
      return { ops: [{ op: "scrollTo", node, x: meta.scrollX + dx * stepX, y: meta.scrollY + dy * stepY }] };
    }
    case "setScrollOffset": {
      const point = actionPoint(req.data, "setScrollOffset");
      return point ? { ops: [{ op: "scrollTo", node, x: point.x, y: point.y }] } : null;
    }
    case "setValue": {
      const value = actionString(req.data);
      if (value === null) return null;
      // Single-line inputs keep their live editor synchronized through the
      // value attribute (DocumentMutator has that special case). Textareas
      // derive the editor from textContent, so replace their text instead.
      return {
        ops: [meta?.role === "multilineTextInput"
          ? { op: "text", node, text: value }
          : { op: "attr", node, name: "value", value }],
      };
    }
    default:
      return null;
  }
}

export class HtmlUiHost {
  private backend: DocBackend;
  private panels = new Map<string, Panel>();
  private order: string[] = []; // insertion order, stable tiebreaker
  private nextId = 0;
  private nextReqId = 1;
  private attrReqs = new Map<number, (v: string | null) => void>();
  private rectReqs = new Map<number, (v: { x: number; y: number; w: number; h: number } | null) => void>();
  private nodesReqs = new Map<number, (v: number[]) => void>();
  private rectsReqs = new Map<number, (v: ({ x: number; y: number; w: number; h: number } | null)[]) => void>();
  private focusedReqs = new Map<number, (v: number) => void>();
  private navReqs = new Map<number, (v: NavNodeInfo[]) => void>();
  private actionHandlers = new Map<string, Set<PanelActionHandler>>();
  private unsubInput: Array<() => void> = [];
  private focusedPanel: string | null = null;
  private pointerPos = { x: -1, y: -1 };
  /** Doc-backend capabilities from the `ready` handshake — e.g. whether the
   *  loaded cdylib supports appendHtml/trimChildren. */
  private caps = { incrementalDom: false, caretRect: false, accessibility: false, ime: false };

  /** App-level UI zoom (zoomKeys) — a multiplier applied on top of each
   *  panel's own `zoom` everywhere the doc scale or input conversion uses
   *  it. `p.zoom` stays the consumer/surface-provided base so per-resize
   *  `setRect`/`setSurfaceSize` calls can't clobber the user's zoom. */
  private zoomKeysEnabled = false;
  private zoomCfg = { step: 1.25, min: 0.25, max: 4, reset: 1 };
  private userZoom = 1;

  private clampUiZoom(z: number): number {
    return Math.min(this.zoomCfg.max, Math.max(this.zoomCfg.min, z));
  }

  /** Effective doc zoom = panel base zoom × the app UI zoom. */
  private effZoom(p: Panel): number {
    return p.zoom * this.userZoom;
  }

  /** Whether THIS host currently holds the text-input arm. The latch is
   *  window-global and shared with non-panel consumers (editor surfaces
   *  arm it for their own textinput use) — a blur on a doc that never
   *  armed must NOT disarm it, so only our own arm gets released. */
  private imeArmed = false;

  /** Position the native IME candidate window from a document-space rect
   *  (element or caret rect in CSS px), applying the same srcRect/zoom
   *  transform as pointer input. */
  private setImeRectFromDocRect(p: Panel, r: { x: number; y: number; w: number; h: number }): void {
    const w = (globalThis as { __nativeWindow?: { setTextInputRect?(x: number, y: number, w: number, h: number): void } }).__nativeWindow;
    if (!w?.setTextInputRect) return;
    const z = this.effZoom(p), k = z * p.scale;
    const sx = p.src ? p.src.x / k : 0;
    const sy = p.src ? p.src.y / k : 0;
    w.setTextInputRect(
      Math.round(p.rect.x + (r.x - sx) * z),
      Math.round(p.rect.y + (r.y - sy) * z),
      Math.max(1, Math.round(r.w * z)),
      Math.max(1, Math.round(r.h * z)),
    );
  }

  /** Native IME wiring — editable focus arms the platform text-input path
   *  (winit set_ime_allowed + TEXTINPUT/Ime::Commit routing) and anchors
   *  the candidate window at the focused element; editable focus leaving
   *  EVERY panel disarms (only when this host armed — see imeArmed).
   *  Duck-typed on __nativeWindow — a no-op under non-native hosts and on
   *  libs predating the text-input exports. Preedit/commit are routed to the
   *  doc through the composition-aware IME input messages when the cdylib
   *  supports them; older cdylibs simply leave the composition invisible
   *  until commit. */
  private syncIme(p: Panel, ev: OsrDomEvent): void {
    const w = (globalThis as { __nativeWindow?: { startTextInput?(): void; stopTextInput?(): void; setTextInputRect?(x: number, y: number, w: number, h: number): void } }).__nativeWindow;
    if (!w?.startTextInput || !w.stopTextInput) return;
    if (p.editing) {
      w.startTextInput();
      this.imeArmed = true;
      // Anchor the IME candidate window at the focused element — panel-
      // local CSS px → physical window px (doc rect minus the srcRect
      // scroll window, scaled by the panel's effective zoom).
      const reqId = this.nextReqId++;
      this.rectReqs.set(reqId, (r) => {
        if (!r || !p.editing) return;
        this.setImeRectFromDocRect(p, r);
      });
      this.send({ type: "getRect", reqId, id: p.id, node: ev.n });
    } else if (this.imeArmed && ![...this.panels.values()].some((q) => q.editing)) {
      // Native IME shutdown is asynchronous on several platforms; clear the
      // doc-side composition synchronously so stale marked text cannot
      // survive focus loss.
      this.input(p.id, { kind: "imeDisabled" });
      this.imeArmed = false;
      w.stopTextInput();
    }
  }

  // ── Accessibility bridge ──
  // Platform-native exposes the optional raw cdylib adapter as a global (the
  // engine module cannot import platform-native without breaking browser/test
  // hosts). This host owns tree composition and action semantics; the native
  // object owns AT-SPI/platform IPC only.
  private a11yBridge: AccessibilityBridge | null = null;
  private a11yWindowListeners: Array<[string, (ev: unknown) => void]> = [];

  private a11yGeometry(p: Panel): AccessibilityGeometry {
    const z = this.effZoom(p);
    const k = z * p.scale;
    return {
      x: p.rect.x,
      y: p.rect.y,
      // Semantic geometry is display/physical px per CSS px. The raster
      // supersample factor is deliberately absent — it changes texel density,
      // not the size or position of UI elements.
      scale: z,
      width: Math.max(1, p.rect.w / z),
      height: Math.max(1, p.rect.h / z),
      scrollX: p.src ? p.src.x / k : 0,
      scrollY: p.src ? p.src.y / k : 0,
      z: p.z,
    };
  }

  private syncA11yGeometry(p: Panel): void {
    this.a11yBridge?.updateGeometry(p.id, this.a11yGeometry(p));
  }

  /** Translate an AccessKit ActionRequest into existing document operations.
   *  Unsupported actions intentionally no-op — that is the AccessKit contract
   *  for actions an application has not implemented yet. */
  private handleA11yAction(p: Panel, req: AccessibilityAction): void {
    const meta = p.a11yNodes.get(req.targetNode);
    // Action dispatch is asynchronous across AT-SPI → Rust queue → JS → ui
    // worker. Blitz node handles can be reused after structural edits, so do
    // not execute an action whose target is absent from the newest snapshot.
    if (!meta) return;
    const translated = translateA11yAction(req, meta);
    if (!translated) return;
    if (translated.focusPanel) {
      this.focusedPanel = p.id;
      this.a11yBridge?.clearFocusExcept(p.id);
    }
    this.send({ type: "mutate", id: p.id, ops: translated.ops });
  }

  private syncA11yWindowState(): void {
    const nw = (globalThis as { __nativeWindow?: {
      focused?: boolean;
      getWindowPos?(): { x: number; y: number };
      getWindowSize?(): { width: number; height: number };
      getWindowBorders?(): { top: number; left: number; bottom: number; right: number } | null;
    } }).__nativeWindow;
    if (!nw || !this.a11yBridge) return;
    this.a11yBridge.setWindowFocus(nw.focused !== false);
    const pos = nw.getWindowPos?.();
    const size = nw.getWindowSize?.();
    if (pos && size) {
      const borders = nw.getWindowBorders?.() ?? { top: 0, left: 0, bottom: 0, right: 0 };
      // NativeWindow::getWindowPos returns the outer/frame origin. AccessKit
      // wants outer window bounds plus the client-area bounds; add frame
      // extents inward for `inner` and outward for `outer`.
      const ix = pos.x + borders.left;
      const iy = pos.y + borders.top;
      const inner = { x0: ix, y0: iy, x1: ix + size.width, y1: iy + size.height };
      const outer = {
        x0: pos.x,
        y0: pos.y,
        x1: pos.x + borders.left + size.width + borders.right,
        y1: pos.y + borders.top + size.height + borders.bottom,
      };
      this.a11yBridge.setWindowBounds(outer, inner);
    }
  }

  /** Bind the optional native platform adapter, if this process has one. */
  private initAccessibilityBridge(): void {
    if (this.a11yBridge) return;
    const raw = (globalThis as { __ddAccessibilityAdapter?: {
      backend?: string;
      updateJson(json: string): boolean;
      pollEvents(): unknown[];
      setWindowFocus?(focused: boolean): void;
      setWindowBounds?(
        outer: { x0: number; y0: number; x1: number; y1: number },
        inner: { x0: number; y0: number; x1: number; y1: number },
      ): void;
    } }).__ddAccessibilityAdapter;
    if (!raw || typeof raw.updateJson !== "function") return;
    this.a11yBridge = new AccessibilityBridge({
      backend: raw.backend ?? "native",
      update: (update) => raw.updateJson(JSON.stringify(update)),
      pollEvents: () => raw.pollEvents(),
      setWindowFocus: (focused) => raw.setWindowFocus?.(focused),
      setWindowBounds: (outer, inner) => raw.setWindowBounds?.(outer, inner),
    }, {
      // Keep semantic-tree serialization lazy just like the platform adapter:
      // no AT client → no per-pump AccessKit extraction cost. The activation
      // request itself is already asynchronous across the Rust/JS boundary;
      // enabling here makes the worker publish full snapshots on its next pump.
      onActiveChange: (active) => this.send({ type: "accessibility", enabled: active }),
    });
    this.syncA11yWindowState();
    const win = (globalThis as { window?: {
      addEventListener?(type: string, listener: (ev: unknown) => void): void;
      removeEventListener?(type: string, listener: (ev: unknown) => void): void;
    } }).window;
    if (win?.addEventListener) {
      ["focus", "blur", "resize", "moved"].forEach((type) => {
        const listener = () => this.syncA11yWindowState();
        win.addEventListener?.(type, listener);
        this.a11yWindowListeners.push([type, listener]);
      });
    }
    log.info("html-ui", `accessibility backend: ${this.a11yBridge.backend}`);
  }

  readonly blit: PanelBlitPass;

  constructor(
    private device: GPUDevice,
    format: GPUTextureFormat,
    backend?: DocBackend,
    opts?: {
      /** ProfilingSAB slot tag for this host's ui worker. */
      profilingTag?: string;
      /** Upload panels via the worker's shared-device view (native only).
       *  Default true; false forces the SAB upload path. */
      gpuUpload?: boolean;
      /** Browser-style Ctrl+= / Ctrl+- / Ctrl+0 app-zoom keys — a shared
       *  UI-zoom multiplier over every panel's `zoom`. `true` takes the
       *  defaults; an object tunes step/bounds/initial. Default off. */
      zoomKeys?: boolean | UiZoomKeysOptions;
    },
  ) {
    this.blit = new PanelBlitPass(device, format);
    this.backend = backend ?? HtmlUiHost.spawnWorker() ?? createLocalBackend();
    this.backend.onMessage((m) => this.handleMessage(m));
    const backendWorker = this.backend.worker as (Worker & { __ddPrepareWorkerTerminate?: () => Promise<void> | null }) | undefined;
    if (backendWorker) backendWorker.__ddPrepareWorkerTerminate = () => this.requestGpuDetach();
    this.profilingTag = opts?.profilingTag ?? "ui";
    this.gpuUpload = opts?.gpuUpload !== false
      && !(typeof process !== "undefined" && process.env?.DOWNDRAFT_NO_UI_GPU === "1");
    const zk = typeof opts?.zoomKeys === "object" ? opts.zoomKeys : {};
    this.zoomKeysEnabled = opts?.zoomKeys !== undefined && opts.zoomKeys !== false;
    this.zoomCfg = {
      step: zk.step && zk.step > 1 ? zk.step : 1.25,
      min: zk.min && zk.min > 0 ? zk.min : 0.25,
      max: zk.max && zk.max > 0 ? zk.max : 4,
      reset: zk.reset && zk.reset > 0 ? zk.reset : 1,
    };
    if (this.zoomCfg.max < this.zoomCfg.min) this.zoomCfg.max = this.zoomCfg.min;
    this.userZoom = this.clampUiZoom(zk.initial ?? this.zoomCfg.reset);
    // The doc-backend story isn't settled while a gpu-direct upgrade is
    // still possible — the gpuReady ack logs the final form at info.
    const gpuDirectPossible = this.gpuUpload
      && this.backend.kind === "worker"
      && getHostCapabilities().supportsMultiWorkerGpu;
    log[gpuDirectPossible ? "debug" : "info"]("html-ui", `doc backend: ${this.backend.kind}`);
    this.attachProfiling();
    this.attachGpu();
    this.initAccessibilityBridge();
  }

  private profilingTag = "ui";
  private profilingSent = false;

  // ── GPU-direct upload ──
  // The ui worker attaches to the host's shared wgpu device (one attach per
  // worker, all docs share it). Panel textures are handed over as worker-owned
  // wgpu aliases cloned by the broker — never as borrows of the host's boxed
  // handle — so texture replacement can't race a worker FFI call into a
  // use-after-free.
  private gpuUpload = true;
  private gpuAttachSent = false;
  private gpuReady = false;
  private gpuDetachAcked = false;
  private gpuDetachPromise: Promise<void> | null = null;
  private gpuDetachResolve: (() => void) | null = null;
  private backendDisposed = false;
  private terminating = false;
  private nextBindSerial = 1;

  /** Hand the worker the shared-device attach payload. Retried from mount()
   *  — like the profiling bridge, the native host may postdate the ctor. */
  private attachGpu(): void {
    if (this.gpuAttachSent || !this.gpuUpload || this.backend.kind !== "worker") return;
    if (!getHostCapabilities().supportsMultiWorkerGpu) return;
    const share = getNativeHost()?.gpuShare;
    // Older platform artifacts lack wgpu_shim_clone_texture. Raw texture
    // borrows are not a safe compatibility fallback — keep the SAB path.
    if (!share?.cloneTextureForWorker) return;
    const payload = share.payload?.();
    if (!payload) return;
    this.gpuAttachSent = true;
    this.send({
      type: "gpuAttach",
      gpu: payload.gpu as { devicePtr: number | bigint; instancePtr: number | bigint; queuePtr: number | bigint; generation: number },
      cells: payload.cells,
    });
  }

  private requestGpuDetach(): Promise<void> | null {
    if (!this.gpuAttachSent || this.backend.kind !== "worker") return null;
    if (this.gpuDetachAcked) return Promise.resolve();
    if (!this.gpuDetachPromise) {
      this.gpuDetachPromise = new Promise<void>((resolve) => { this.gpuDetachResolve = resolve; });
      this.terminating = true;
      this.send({ type: "gpuDetach" });
      untrackedTimeout(() => {
        if (!this.gpuDetachAcked) {
          this.gpuDetachResolve?.();
          this.disposeBackend();
        }
      }, 500);
    }
    return this.gpuDetachPromise;
  }

  private disposeBackend(): void {
    if (this.backendDisposed) return;
    this.backendDisposed = true;
    this.backend.dispose();
  }

  /** Hand the engine ProfilingSAB to the ui worker so the devtools perf tab
   *  can see it. Retried from mount() — the profiling bridge is created by
   *  initDevTools, which may run after this host exists. */
  private attachProfiling(): void {
    if (this.profilingSent || this.backend.kind !== "worker") return;
    const g = globalThis as Record<string, any>;
    const bridge = g.window?.__downdraftDevtools?.__getProfilingBridge?.()
      ?? g.__downdraftDevtools?.__getProfilingBridge?.();
    const sab = bridge?.getProfilingSAB?.();
    if (!sab) return;
    this.profilingSent = true;
    this.send({ type: "profilingAttach", sab, workerTag: this.profilingTag, layout: bridge.getLayoutParams?.() });
  }

  private static spawnWorker(): DocBackend | null {
    try {
      const w = new Worker(new URL("./ui-worker.ts", import.meta.url));
      // Don't let a leaked doc worker pin the runtime after the window closes.
      (w as any).unref?.();
      w.addEventListener("error", (e) => {
        // Expected terminate() during teardown fires a contentless error
        // event — not a fault (see doc-backend.ts dispose).
        if ((w as any).__ddExpectTerminate && !(e as ErrorEvent).message) return;
        const ee = e as ErrorEvent;
        const detail = ee.message ?? (ee.filename ? `${ee.filename}:${ee.lineno ?? "?"}` : `type=${e.type}`);
        log.error("html-ui", `ui-worker error: ${detail}`);
      });
      w.addEventListener("messageerror", (e) => log.error("html-ui", `ui-worker messageerror: ${e.data}`));
      return createWorkerBackend(w);
    } catch (err) {
      log.warn("html-ui", `worker unavailable, falling back to in-process docs: ${err}`);
      return null;
    }
  }

  // ── Panels ──

  mount(spec: PanelSpec): UiPanelHandle {
    this.attachProfiling(); // retry — the profiling bridge may postdate ctor
    this.attachGpu(); // retry — the native host may postdate the ctor
    this.initAccessibilityBridge(); // retry — native optional cdylib may postdate ctor
    const id = spec.id ?? `panel-${this.nextId++}`;
    const scale = spec.scale ?? 2;
    const zoom = spec.zoom && spec.zoom > 0 ? spec.zoom : 1;
    const panel: Panel = {
      id, spec, rect: { ...spec.rect }, z: spec.z ?? 0, scale, zoom,
      docH: spec.docH ?? null, docW: spec.docW ?? null, src: null,
      texture: null, texW: 0, texH: 0, ubo: null, bindGroup: null,
      handlers: new Set(spec.onEvent ? [spec.onEvent] : []),
      editing: false, caret: null, sprite: null, spriteUbo: null, spriteBg: null, spriteBgTex: null,
      trackedRects: {},
      sab: null, sabI32: null, lastSeq: 0, lastRect: null,
      gpuBound: false, boundPtr: null, boundBindSerial: null,
      postedBindPtr: null, postedBindSerial: null, postedBindSrcPtr: null,
      fit: !!spec.fit,
      fitDebounceMs: typeof spec.fit === "object" ? Math.max(0, spec.fit.debounceMs ?? 0) : 0,
      fitTimer: null,
      a11yNodes: new Map(),
    };
    this.panels.set(id, panel);
    this.order.push(id);
    this.markDirty();
    // Doc viewport scale = raster px per CSS px = scale * zoom; layout size
    // is rect/zoom CSS px so the raster still covers rect*scale texture px.
    const eff = zoom * this.userZoom;
    this.send({ type: "create", id, cssW: spec.docW ?? spec.rect.w / eff, cssH: spec.docH ?? spec.rect.h / eff, scale: scale * eff, html: spec.html, maxFps: spec.maxFps, smoothWheel: spec.smoothWheel });
    // GPU-direct: create the panel texture eagerly so the worker's texBind
    // lands before its first upload — the host knows raster dims at mount.
    if (this.gpuReady) this.bindPanelTex(panel);
    return this.handleFor(panel);
  }

  private handleFor(p: Panel): UiPanelHandle {
    // Mutation dedupe — every op posted marks Blitz dirty and triggers a
    // full resolve+repaint+diff in the worker, so a per-frame writer that
    // re-sends unchanged values (fps text, static styles) pays a full doc
    // repaint for nothing. Cache last-sent values per (op, target, field);
    // ops that can invalidate tracked state (html rebuilds, attr removal)
    // flush their entries.
    const sent = new Map<string, string>();
    const mkey = (op: DocMutation, field: string) =>
      `${op.op}|${op.node ?? ""}|${op.sel ?? ""}|${field}`;
    const filterOps = (ops: DocMutation[]): DocMutation[] =>
      ops.filter((op) => {
        switch (op.op) {
          case "text": case "attr": case "style": {
            const field = op.op === "text" ? "" : op.op === "attr" ? op.name : op.prop;
            const value = op.op === "text" ? op.text : op.value;
            const k = mkey(op, field);
            if (sent.get(k) === value) return false;
            sent.set(k, value);
            return true;
          }
          case "rattr": sent.delete(mkey(op, op.name)); return true;
          case "innerHtml": sent.clear(); return true;
          default: return true;
        }
      });
    const mutate = (op: DocMutation) => {
      const ops = filterOps([op]);
      if (ops.length) this.send({ type: "mutate", id: p.id, ops });
    };
    const tgt = (t: number | string) =>
      typeof t === "number" ? { node: t } : { sel: t };
    return {
      id: p.id,
      get rect() { return { ...p.rect }; },
      setHtml: (html) => { sent.clear(); p.caret = null; p.sprite = null; this.send({ type: "setHtml", id: p.id, html }); },
      setText: (t, text) => mutate({ op: "text", ...tgt(t), text }),
      setAttr: (t, name, value) => mutate({ op: "attr", ...tgt(t), name, value }),
      removeAttr: (t, name) => mutate({ op: "rattr", ...tgt(t), name }),
      setStyle: (t, prop, value) => mutate({ op: "style", ...tgt(t), prop, value }),
      setInnerHtml: (t, html) => mutate({ op: "innerHtml", ...tgt(t), html }),
      appendHtml: (t, html) => mutate({ op: "appendHtml", ...tgt(t), html }),
      trimChildren: (t, keep) => mutate({ op: "trimChildren", ...tgt(t), keep }),
      mutate: (ops) => {
        const out = filterOps(ops);
        if (out.length) this.send({ type: "mutate", id: p.id, ops: out });
      },
      focus: (t) => {
        // Claim key routing host-side too — a panel that asks for DOM focus
        // wants the keys (modal overlays rely on this for Escape etc.).
        this.focusedPanel = p.id;
        this.a11yBridge?.clearFocusExcept(p.id);
        mutate({ op: "focus", ...(t === undefined ? {} : tgt(t)) });
      },
      setMaxFps: (maxFps) => this.send({ type: "fps", id: p.id, maxFps }),
      setRect: (rect, zoom) => {
        const r = p.rect;
        const z = zoom && zoom > 0 ? zoom : p.zoom;
        if (r.x === rect.x && r.y === rect.y && r.w === rect.w && r.h === rect.h && z === p.zoom) return;
        // docW/docH override the layout size — a rect change in an
        // overridden dimension is display-only, not a doc resize.
        const resized = (p.docW === null && r.w !== rect.w)
          || (p.docH === null && r.h !== rect.h) || z !== p.zoom;
        p.rect = { ...rect };
        p.zoom = z;
        this.markDirty();
        // Pure moves (same size/zoom) are compositor-only — the doc layout
        // depends on cssW/cssH, which is unchanged, so skip the resize +
        // texture realloc. This is the cheap path for panels that track a
        // scrolled ancestor's content (chart overlays on docH bodies).
        if (resized) this.sendPanelResize(p);
        this.syncA11yGeometry(p);
      },
      setDocHeight: (h) => {
        if (p.docH === h) return;
        p.docH = h;
        this.markDirty();
        this.sendPanelResize(p);
      },
      setDocWidth: (w) => {
        if (p.docW === w) return;
        p.docW = w;
        this.markDirty();
        this.sendPanelResize(p);
      },
      setSrcRect: (src, opts) => {
        const snap = opts?.snap ?? (opts?.fractional ? false : true);
        const next = src ? snappedSrcRect(src, snap) : null;
        if (next === null && p.src === null) return;
        if (next && p.src && next.x === p.src.x && next.y === p.src.y && next.w === p.src.w && next.h === p.src.h) return;
        p.src = next ? { ...next } : null;
        this.markDirty();
        this.syncA11yGeometry(p);
      },
      setSprite: (sprite) => {
        if (sprite === null && p.sprite === null) return;
        if (sprite && p.sprite
          && sprite.at.x === p.sprite.at.x && sprite.at.y === p.sprite.at.y
          && sprite.src.x === p.sprite.src.x && sprite.src.y === p.sprite.src.y
          && sprite.src.w === p.sprite.src.w && sprite.src.h === p.sprite.src.h
          && sprite.modulate?.join() === p.sprite.modulate?.join()) return;
        p.sprite = sprite ? { src: { ...sprite.src }, at: { ...sprite.at }, modulate: sprite.modulate ? [...sprite.modulate] : undefined } : null;
        this.markDirty();
      },
      setZ: (z) => { if (p.z === z) return; p.z = z; this.markDirty(); this.syncA11yGeometry(p); },
      setInteractive: (on) => { p.spec.interactive = on; },
      onEvent: (fn) => { p.handlers.add(fn); return () => { p.handlers.delete(fn); }; },
      watchRects: (sels) => { this.send({ type: "watchRects", id: p.id, sels: [...sels] }); },
      trackedRect: (sel) => p.trackedRects[sel] ?? null,
      getAttr: (t, name) => new Promise((resolve) => {
        const reqId = this.nextReqId++;
        this.attrReqs.set(reqId, resolve);
        this.send({ type: "getAttr", reqId, id: p.id, name, ...tgt(t) });
      }),
      getRect: (t) => new Promise((resolve) => {
        const reqId = this.nextReqId++;
        this.rectReqs.set(reqId, resolve);
        this.send({ type: "getRect", reqId, id: p.id, ...tgt(t) });
      }),
      queryAll: (selector) => new Promise((resolve) => {
        const reqId = this.nextReqId++;
        this.nodesReqs.set(reqId, resolve);
        this.send({ type: "queryAll", reqId, id: p.id, sel: selector });
      }),
      getRects: (nodes) => new Promise((resolve) => {
        const reqId = this.nextReqId++;
        this.rectsReqs.set(reqId, resolve);
        this.send({ type: "getRects", reqId, id: p.id, nodes });
      }),
      focusedNode: () => new Promise((resolve) => {
        const reqId = this.nextReqId++;
        this.focusedReqs.set(reqId, resolve);
        this.send({ type: "getFocused", reqId, id: p.id });
      }),
      scrollIntoView: (t, opts) =>
        mutate({ op: "scrollIntoView", ...tgt(t), smooth: opts?.smooth, vertical: opts?.vertical, horizontal: opts?.horizontal }),
      scrollTo: (t, x, y, smooth) =>
        mutate({ op: "scrollTo", ...tgt(t), x, y, smooth }),
      click: (t) => mutate({ op: "click", ...tgt(t) }),
      sendKey: (down, key, opts) =>
        this.send({ type: "input", id: p.id, msg: { kind: "key", down, key, code: opts?.code, text: opts?.text, mods: opts?.mods } }),
      // Callers pass panel-local display px (like real pointer events) —
      // convert to doc CSS px here the same way local() does, including the
      // srcRect window offset on docH panels.
      sendPointer: (msg) => {
        const z = this.effZoom(p), k = z * p.scale;
        const sx = p.src ? p.src.x / k : 0, sy = p.src ? p.src.y / k : 0;
        this.input(p.id,
          msg.kind === "wheel"
            ? { ...msg, x: msg.x / z + sx, y: msg.y / z + sy, deltaX: msg.deltaX / z, deltaY: msg.deltaY / z }
            : { ...msg, x: msg.x / z + sx, y: msg.y / z + sy });
      },
      navSnapshot: (sel) => new Promise((resolve) => {
        const reqId = this.nextReqId++;
        this.navReqs.set(reqId, resolve);
        this.send({ type: "navSnapshot", reqId, id: p.id, sel });
      }),
      dispose: () => this.unmount(p.id),
    };
  }

  /**
   * Surface extent changed — converge every `fit` panel. The quad rect and
   * input zoom update immediately so the panel keeps covering the surface
   * (the previous texture stretches across the gap); the doc re-layout and
   * texture realloc — the expensive half — runs on a per-panel trailing
   * edge (`fitDebounceMs`, 0 = this call). winit emits a resize per pixel
   * during drags plus a ScaleFactorChanged on monitor crossings, so
   * coalescing here keeps retexturing out of the resize storm.
   *
   * `bufW`/`bufH` are backing-buffer px (RenderSurface.width/height);
   * `zoom` is buffer px per CSS px (RenderSurface.width/clientWidth).
   */
  setSurfaceSize(bufW: number, bufH: number, zoom: number): void {
    const w = Math.max(1, Math.round(bufW));
    const h = Math.max(1, Math.round(bufH));
    const z = zoom > 0 ? zoom : 1;
    this.panels.forEach((p) => {
      if (!p.fit) return;
      const r = p.rect;
      if (r.x === 0 && r.y === 0 && r.w === w && r.h === h && p.zoom === z) return;
      p.rect = { x: 0, y: 0, w, h };
      p.zoom = z;
      this.markDirty();
      if (p.fitDebounceMs <= 0) { this.sendPanelResize(p); this.syncA11yGeometry(p); return; }
      if (p.fitTimer) clearTimeout(p.fitTimer);
      p.fitTimer = setTimeout(() => {
        p.fitTimer = null;
        this.sendPanelResize(p);
        this.syncA11yGeometry(p);
      }, p.fitDebounceMs);
    });
  }

  /** The shared UI-zoom multiplier — `1` unless the `zoomKeys` shortcut or
   *  `setUiZoom` changed it. */
  get uiZoom(): number { return this.userZoom; }

  /** Set the app UI zoom (clamped to the zoomKeys bounds; default
   *  0.25–4). Every panel re-lays out at the new effective zoom right
   *  away — discrete zoom steps don't need the fit debounce, and a
   *  pending fit relayout is superseded so it can't double-send. */
  setUiZoom(z: number): void {
    const c = this.clampUiZoom(z);
    if (c === this.userZoom) return;
    this.userZoom = c;
    this.panels.forEach((p) => {
      if (p.fitTimer) { clearTimeout(p.fitTimer); p.fitTimer = null; }
      this.sendPanelResize(p);
      this.syncA11yGeometry(p);
    });
  }

  /** Doc `resize` + GPU-direct rebind for the panel's current rect/zoom. */
  private sendPanelResize(p: Panel): void {
    const z = this.effZoom(p);
    this.send({ type: "resize", id: p.id, cssW: p.docW ?? p.rect.w / z, cssH: p.docH ?? p.rect.h / z, scale: p.scale * z });
    this.bindPanelTex(p); // rebind the worker to the resized texture
  }

  unmount(id: string): void {
    const p = this.panels.get(id);
    if (!p) return;
    this.panels.delete(id);
    this.markDirty();
    if (p.fitTimer) { clearTimeout(p.fitTimer); p.fitTimer = null; }
    this.order = this.order.filter((x) => x !== id);
    this.retireTexture(p);
    p.ubo?.destroy();
    p.sab = null;
    p.sabI32 = null;
    if (this.focusedPanel === id) this.focusedPanel = null;
    if (this.pointerDownOn === id) { this.pointerDownOn = null; this.onPressChange?.(null); }
    this.a11yBridge?.removeSource(id);
    this.send({ type: "destroy", id });
  }

  /** Register a `ui://` resource (fonts/images/css) served to every doc. */
  registerResource(url: string, bytes: Uint8Array | ArrayBuffer): void {
    const b = bytes instanceof Uint8Array ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes;
    this.send({ type: "resource", url, bytes: b as ArrayBuffer }, [b as ArrayBuffer]);
  }

  /** Subscribe to `data-action` clicks across all panels. */
  onAction(action: string, fn: PanelActionHandler): () => void {
    let set = this.actionHandlers.get(action);
    if (!set) this.actionHandlers.set(action, set = new Set());
    set.add(fn);
    return () => { set.delete(fn); };
  }

  /** Fires when a pointer press on a panel starts (panelId) and ends (null)
   *  — lets consumers hold DOM mutations stable across a click so a rebuild
   *  can't destroy the pressed element (or a just-focused input) mid-gesture. */
  onPressChange: ((panelId: string | null) => void) | null = null;

  /** True when the pointer is inside any panel rect (UI owns the cursor).
   *  Optional coords hit-test a specific point instead of the last seen
   *  pointer position — the right check inside pointer-event handlers, where
   *  pointerPos may lag the event. */
  isPointerOverUI(x?: number, y?: number): boolean {
    return this.panelAt(x ?? this.pointerPos.x, y ?? this.pointerPos.y) !== null;
  }

  /** Doc-backend capabilities (populated by the `ready` handshake —
   *  `incrementalDom` is false until then, and forever on old cdylibs). */
  get docCaps(): { incrementalDom: boolean; caretRect: boolean; accessibility: boolean } { return this.caps; }

  /** Which doc backend is live — "worker" (raster off-thread) or "local". */
  get backendKind(): "worker" | "local" { return this.backend.kind; }

  /** Damage flag for AppRenderer's damage gate — set wherever the
   *  composited output can change (new pixels, quad moves, panel
   *  add/remove); polled + cleared by the renderer each tick. Starts
   *  dirty: the first frames must draw before any producer marks. */
  private uiDirty = true;
  /** Wake hook — createHtmlUi wires this to ctx.requestFrame() so damage
   *  re-arms the render chain when it is parked on the idle keepalive;
   *  without it a late doc frame would wait for the next keepalive tick. */
  onDamage: (() => void) | null = null;
  private markDirty(): void { this.uiDirty = true; this.onDamage?.(); }

  // ── Animated caret overlay (Salticus-style blink + eased slide) ──
  // Raster frames carry the focused editable's caret rect (doc CSS px);
  // caret-only movement, which produces no pixel damage once the in-raster
  // caret is suppressed via caret-color:transparent, arrives on the sideband
  // "caret" channel. The host owns the animation: blink alpha runs on a
  // wall-clock period that RESETS on every caret move (OS convention), and
  // position eases toward the target so typing/clicking slides the caret
  // instead of jumping.

  /** Shown caret position in doc CSS px + the doc-space target it eases
   *  toward. `panelId` tracks which panel's caret is live — only one
   *  editable can hold focus across all docs. */
  private caretAnim = {
    panelId: "",
    x: 0, y: 0,
    tx: 0, ty: 0, tw: 0, th: 0,
    /** Wall-clock ms the current blink cycle began — reset on caret moves
     *  so the caret is always visible right after typing/navigation. */
    blinkOrigin: 0,
    /** Wall-clock ms of the last rendered frame (dt source). */
    lastDrawT: 0,
    /** Blink alpha at the last drawn frame — takeDirty compares against it
     *  to wake only on phase flips instead of keeping the chain hot for the
     *  whole time an input is focused. */
    lastAlpha: -1,
    /** Lazily-built 1×1 white texture + ubo for the caret quad. */
    tex: null as GPUTexture | null,
    ubo: null as GPUBuffer | null,
    bg: null as GPUBindGroup | null,
  };
  /** 1.06s blink period: 530ms visible / 530ms hidden. */
  private static readonly CARET_PERIOD = 1060;
  private static readonly CARET_VISIBLE = 530;
  /** Caret tint — matches the kit's --dd-accent (#4fc2f7). */
  private static readonly CARET_RGB: [number, number, number] = [0.31, 0.76, 0.97];

  private caretBlinkAlpha(now: number): number {
    return ((now - this.caretAnim.blinkOrigin) % HtmlUiHost.CARET_PERIOD) < HtmlUiHost.CARET_VISIBLE ? 1 : 0;
  }

  /** The panel whose caret should draw, or null. Frames carry the caret
   *  only while an editable is focused, so a non-null p.caret IS the live
   *  caret (cross-panel focus churn clears the old one via its own frame). */
  private caretPanel(): Panel | null {
    for (const p of this.panels.values()) if (p.caret) return p;
    return null;
  }

  /** Frame needed for caret animation: blink phase flipped since the last
   *  draw, or the eased position hasn't settled on the target. */
  private caretNeedsFrame(now: number): boolean {
    const a = this.caretAnim;
    const p = this.caretPanel();
    if (!p) { this.disarmCaretWake(); return a.lastAlpha > 0; }
    this.armCaretWake(now);
    if (a.panelId !== p.id) return true; // caret appeared / moved panels
    const moving = Math.abs(a.tx - a.x) >= 0.5 || Math.abs(a.ty - a.y) >= 0.5;
    return moving || this.caretBlinkAlpha(now) !== a.lastAlpha;
  }

  /** Under damageOnly, takeDirty is only polled on scheduled ticks — a blink
   *  phase boundary can fall between two keepalive polls and arrive late or
   *  not at all, leaving a "never blinks" caret. Arm a one-shot timer for
   *  the exact next boundary so the chain wakes on cadence; disarmed as soon
   *  as no editable holds focus. */
  private caretWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private caretWakeAt = 0;
  private armCaretWake(now: number): void {
    const a = this.caretAnim;
    const elapsed = (now - a.blinkOrigin) % HtmlUiHost.CARET_PERIOD;
    const inOn = elapsed < HtmlUiHost.CARET_VISIBLE;
    const boundary = now - elapsed + (inOn ? HtmlUiHost.CARET_VISIBLE : HtmlUiHost.CARET_PERIOD);
    if (boundary === this.caretWakeAt && this.caretWakeTimer) return;
    this.disarmCaretWake();
    this.caretWakeAt = boundary;
    this.caretWakeTimer = setTimeout(() => { this.caretWakeTimer = null; this.markDirty(); }, Math.max(4, boundary - now));
  }
  private disarmCaretWake(): void {
    if (this.caretWakeTimer) { clearTimeout(this.caretWakeTimer); this.caretWakeTimer = null; }
    this.caretWakeAt = 0;
  }

  /** Append a panel's compositor sprite (drag ghost) to the draw list —
   *  a crop of its own raster moved by pure host state. */
  private drawSprite(draw: CompositePanel[], p: Panel): void {
    const s = p.sprite;
    if (!s || !p.bindGroup || !p.ubo || !p.texture || p.texW <= 0 || p.texH <= 0) return;
    const z = this.effZoom(p), k = z * p.scale;
    // src: texture texel = doc px * k (doc origin = texel origin).
    const tx0 = s.src.x * k, ty0 = s.src.y * k;
    const tw = s.src.w * k, th = s.src.h * k;
    if (tw <= 0 || th <= 0 || tx0 >= p.texW || ty0 >= p.texH) return;
    // dst: doc px → screen, undoing the scroll window like the caret.
    const sx = p.src ? p.src.x / k : 0;
    const sy = p.src ? p.src.y / k : 0;
    let dx = p.rect.x + (s.at.x - sx) * z;
    let dy = p.rect.y + (s.at.y - sy) * z;
    let dw = s.src.w * z, dh = s.src.h * z;
    let u0 = tx0 / p.texW, v0 = ty0 / p.texH, u1 = (tx0 + tw) / p.texW, v1 = (ty0 + th) / p.texH;
    // Clamp UVs to the texture and shrink the quad in step.
    if (u1 > 1) { dw *= (1 - u0) / (u1 - u0); u1 = 1; }
    if (v1 > 1) { dh *= (1 - v0) / (v1 - v0); v1 = 1; }
    // Clip the destination quad to the panel's display rect, trimming the
    // src window by the same fraction so a partially-offscreen ghost
    // doesn't smear.
    const px1 = p.rect.x + p.rect.w, py1 = p.rect.y + p.rect.h;
    if (dx < p.rect.x) { const f = (p.rect.x - dx) / dw; u0 += (u1 - u0) * f; dw -= p.rect.x - dx; dx = p.rect.x; }
    if (dy < p.rect.y) { const f = (p.rect.y - dy) / dh; v0 += (v1 - v0) * f; dh -= p.rect.y - dy; dy = p.rect.y; }
    if (dx + dw > px1) { const over = dx + dw - px1; u1 -= (u1 - u0) * (over / dw); dw -= over; }
    if (dy + dh > py1) { const over = dy + dh - py1; v1 -= (v1 - v0) * (over / dh); dh -= over; }
    if (dw <= 0.5 || dh <= 0.5) return;
    // Dedicated ubo + bind group: sharing p.ubo would let this entry's
    // writeBuffer clobber the panel's uniforms (see field note above).
    if (!p.spriteUbo) p.spriteUbo = this.blit.createUbo();
    if (!p.spriteBg || p.spriteBgTex !== p.texture) {
      p.spriteBg = this.blit.createBindGroup(p.texture, p.spriteUbo, "rgba8unorm");
      p.spriteBgTex = p.texture;
    }
    draw.push({ bindGroup: p.spriteBg, ubo: p.spriteUbo, rect: { x: dx, y: dy, w: dw, h: dh }, src: [u0, v0, u1, v1], modulate: s.modulate });
  }

  /** Advance the caret animation and append its quad to the draw list. */
  private drawCaret(draw: CompositePanel[], now: number): void {
    const a = this.caretAnim;
    const p = this.caretPanel();
    const dt = Math.min(100, Math.max(0, now - (a.lastDrawT || now)));
    a.lastDrawT = now;
    if (!p) { a.lastAlpha = 0; a.panelId = ""; return; }
    const c = p.caret!;
    const targetMoved = c.x !== a.tx || c.y !== a.ty || c.w !== a.tw || c.h !== a.th;
    if (a.panelId !== p.id || targetMoved) {
      // New caret / moved target: snap-only-on-first, then ease; blink
      // restarts so the caret is visible exactly when it moves.
      if (a.panelId !== p.id) { a.x = c.x; a.y = c.y; }
      a.panelId = p.id;
      a.tx = c.x; a.ty = c.y; a.tw = c.w; a.th = c.h;
      a.blinkOrigin = now;
    }
    const ease = 1 - Math.exp(-dt * 0.02); // ~τ=50ms exponential approach
    a.x += (a.tx - a.x) * ease;
    a.y += (a.ty - a.y) * ease;
    if (Math.abs(a.tx - a.x) < 0.5) a.x = a.tx;
    if (Math.abs(a.ty - a.y) < 0.5) a.y = a.ty;

    const alpha = this.caretBlinkAlpha(now);
    a.lastAlpha = alpha;
    if (!alpha) return;

    // Doc CSS px → surface px: same mapping as the IME anchor — undo the
    // srcRect scroll window, scale by effective zoom, offset to the quad.
    const z = this.effZoom(p), k = z * p.scale;
    const sx = p.src ? p.src.x / k : 0;
    const sy = p.src ? p.src.y / k : 0;
    const dx = p.rect.x + (a.x - sx) * z;
    const dy = p.rect.y + (a.y - sy) * z;
    const dw = Math.max(1, a.tw * z);
    const dh = Math.max(1, a.th * z);
    // Clip to the panel's displayed quad — a scrolled-to-edge caret must
    // not bleed outside its doc.
    const cx = Math.max(p.rect.x, Math.min(dx, p.rect.x + p.rect.w - dw));
    const cy = Math.max(p.rect.y, Math.min(dy, p.rect.y + p.rect.h - dh));
    if (cy >= p.rect.y + p.rect.h || cy + dh <= p.rect.y) return;

    if (!a.tex) {
      a.tex = this.device.createTexture({ size: [1, 1, 1], format: "rgba8unorm-srgb", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      this.device.queue.writeTexture({ texture: a.tex }, new Uint8Array([255, 255, 255, 255]), {}, { width: 1, height: 1, depthOrArrayLayers: 1 });
    }
    if (!a.ubo) a.ubo = this.blit.createUbo();
    if (!a.bg) a.bg = this.blit.createBindGroup(a.tex, a.ubo);
    const [r, g, b] = HtmlUiHost.CARET_RGB;
    draw.push({ bindGroup: a.bg, ubo: a.ubo, rect: { x: cx, y: cy, w: dw, h: dh }, src: [0, 0, 1, 1], modulate: [r, g, b, 1], srgbView: true });
  }

  /** Compositor surface for AppRenderer's end-of-frame UI pass. */
  get compositor(): { hasContent(): boolean; takeDirty(): boolean; render(pass: GPURenderPassEncoder, w: number, h: number): void } {
    return {
      // Polling here too: under damageOnly the render chain parks on a
      // keepalive timer, and takeDirty is the only compositor call that
      // still runs — without it a SAB-only frame (gpuUpload off) arriving
      // while idle would never be noticed until an unrelated wake.
      // Caret: wakes only on blink-phase flips and unsettled slides, so a
      // focused input costs ~2 wakeups/sec, not a hot loop.
      takeDirty: () => { this.pollSabFrames(); const d = this.uiDirty || this.caretNeedsFrame(performance.now()); this.uiDirty = false; return d; },
      // Polling here (not only in render) means a freshly-bound panel's
      // first SAB frame lands the same frame — hasContent is what gates the
      // compositor into the UI pass.
      hasContent: () => {
        this.pollSabFrames();
        return [...this.panels.values()].some((p) => p.bindGroup !== null);
      },
      render: (pass, w, h) => {
        this.pollSabFrames();
        const draw: CompositePanel[] = this.sortedPanels()
          .filter((p) => p.bindGroup && p.ubo)
          .map((p) => ({
            bindGroup: p.bindGroup!, ubo: p.ubo!, rect: p.rect,
            src: p.src
              ? [p.src.x / p.texW, p.src.y / p.texH,
                 (p.src.x + p.src.w) / p.texW, (p.src.y + p.src.h) / p.texH] as [number, number, number, number]
              : undefined,
          }));
        for (const p of this.panels.values()) if (p.sprite) this.drawSprite(draw, p);
        this.drawCaret(draw, performance.now());
        this.blit.render(pass, draw, w, h);
      },
    };
  }

  dispose(): void {
    this.panels.forEach((p) => {
      if (p.editing) this.input(p.id, { kind: "imeDisabled" });
    });
    if (this.imeArmed) {
      this.imeArmed = false;
      (globalThis as { __nativeWindow?: { stopTextInput?(): void } }).__nativeWindow?.stopTextInput?.();
    }
    this.unsubInput.forEach((u) => u());
    this.unsubInput = [];
    const win = (globalThis as { window?: { removeEventListener?(type: string, listener: (ev: unknown) => void): void } }).window;
    this.a11yWindowListeners.forEach(([type, listener]) => win?.removeEventListener?.(type, listener));
    this.a11yWindowListeners = [];
    this.a11yBridge?.dispose();
    this.a11yBridge = null;
    this.disarmCaretWake();
    if (this.moveTimer) { clearTimeout(this.moveTimer); this.moveTimer = null; }
    for (const p of this.panels.values()) { if (p.fitTimer) clearTimeout(p.fitTimer); this.retireTexture(p); p.ubo?.destroy(); p.spriteUbo?.destroy(); p.sab = null; p.sabI32 = null; }
    this.panels.clear();
    this.order = [];
    if (this.gpuAttachSent && this.backend.kind === "worker" && !this.gpuDetachAcked) {
      // Graceful detach: let the worker drop its shared-device view before
      // terminate() kills it — an un-detached view stalls the broker's
      // retire() until timeout. The worker's texture aliases are worker-owned,
      // so even the unacked path only leaks those aliases; it cannot dangling-
      // reference the host textures destroyed above.
      void this.requestGpuDetach();
      return;
    }
    this.disposeBackend();
  }

  // ── Input coalescing ──
  // Pointermove dominates UI input traffic; at 120Hz+ input rates each move
  // used to become its own worker message + DOM dispatch. Leading-edge
  // dispatch: with no burst in flight the move sends immediately — hover
  // and hit-test feedback pay no queue latency. During a burst (input
  // faster than the ~8ms window) only the latest move per panel is kept
  // and flushed on the trailing edge — ordering vs. down/up/wheel/key is
  // preserved by flushing pending moves before any other input send.
  private pendingMoves = new Map<string, DocInputMsg>();
  private moveTimer: ReturnType<typeof setTimeout> | null = null;

  private queueMove(id: string, msg: DocInputMsg): void {
    if (!this.moveTimer) {
      this.send({ type: "input", id, msg });
      this.moveTimer = setTimeout(() => this.flushMoves(), 8);
      return;
    }
    this.pendingMoves.set(id, msg);
  }

  private flushMoves(): void {
    if (this.moveTimer) { clearTimeout(this.moveTimer); this.moveTimer = null; }
    if (!this.pendingMoves.size) return;
    this.pendingMoves.forEach((msg, id) => this.send({ type: "input", id, msg }));
    this.pendingMoves.clear();
  }

  private input(id: string, msg: DocInputMsg): void {
    if (msg.kind === "move") { this.queueMove(id, msg); return; }
    this.flushMoves();
    this.send({ type: "input", id, msg });
  }

  // ── Input ──

  /** Attach to the renderer input bus at UI priority (before app handlers). */
  bindInput(bus: RendererInputBus): void {
    const modsOf = (e: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }) => {
      const m: string[] = [];
      if (e.shiftKey) m.push("shift");
      if (e.ctrlKey) m.push("ctrl");
      if (e.altKey) m.push("alt");
      if (e.metaKey) m.push("meta");
      return m;
    };
    const input = (id: string, msg: DocInputMsg) => this.input(id, msg);
    // Screen px → doc CSS px: divide by the panel zoom, then add the srcRect
    // window's doc-space offset — on docH (full-content-height) panels the
    // visible texel window starts at src.y, so hit tests must see the same
    // shifted coordinates the doc laid out.
    const local = (p: Panel, e: { clientX: number; clientY: number }) => {
      const z = this.effZoom(p), k = z * p.scale;
      return {
        x: (e.clientX - p.rect.x) / z + (p.src ? p.src.x / k : 0),
        y: (e.clientY - p.rect.y) / z + (p.src ? p.src.y / k : 0),
      };
    };

    // App zoom keys (opt-in via ctor `zoomKeys`) — browser convention:
    // Ctrl+= / Ctrl+- step the UI zoom, Ctrl+0 resets. Priority -30 puts
    // the gesture ahead of nav (-20) and panel key routing (-10): zooming
    // is an app-level command, so it wins over in-doc handlers and focused
    // inputs (a browser also zooms while a text field has focus).
    if (this.zoomKeysEnabled) {
      this.unsubInput.push(bus.onKeyDown((e: KeyboardEvent, ctrl: InputEventControl) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        const k = e.key, c = e.code;
        if (k === "=" || k === "+" || c === "Equal" || c === "NumpadAdd") this.setUiZoom(this.userZoom * this.zoomCfg.step);
        else if (k === "-" || k === "_" || c === "Minus" || c === "NumpadSubtract") this.setUiZoom(this.userZoom / this.zoomCfg.step);
        else if (k === "0" || c === "Digit0" || c === "Numpad0") this.setUiZoom(this.zoomCfg.reset);
        else return;
        ctrl.stopPropagation();
      }, -30));
    }

    this.unsubInput.push(
      bus.onPointerMove((e: PointerEvent, _ctrl: InputEventControl) => {
        this.pointerPos = { x: e.clientX, y: e.clientY };
        // Hover + drag continuity: moves go to the captured/hovered panel.
        const target = this.panels.get(this.pointerDownOn ?? "") ?? this.panelAt(e.clientX, e.clientY);
        if (target) input(target.id, { kind: "move", ...local(target, e), mods: modsOf(e) });
      }, -10),
      bus.onPointerDown((e: PointerEvent, ctrl: InputEventControl) => {
        const p = this.panelAt(e.clientX, e.clientY);
        if (!p) {
          // Click into the world: release DOM focus (blurs an active input).
          if (this.focusedPanel) {
            this.send({ type: "mutate", id: this.focusedPanel, ops: [{ op: "focus" }] });
            this.focusedPanel = null;
            this.a11yBridge?.clearFocusExcept(undefined);
          }
          return;
        }
        ctrl.stopPropagation();
        // A missed release (window blur mid-press) leaves pointerDownOn
        // set — the new press supersedes it, so release the stale latch.
        if (this.pointerDownOn) this.onPressChange?.(null);
        this.pointerDownOn = p.id;
        this.onPressChange?.(p.id);
        this.focusedPanel = p.id;
        this.a11yBridge?.clearFocusExcept(p.id);
        const c = local(p, e);
        input(p.id, { kind: "down", ...c, button: btn(e.button), mods: modsOf(e) });
      }, -10),
      bus.onPointerUp((e: PointerEvent, ctrl: InputEventControl) => {
        const downOn = this.pointerDownOn ? this.panels.get(this.pointerDownOn) : null;
        const hadDown = this.pointerDownOn !== null;
        this.pointerDownOn = null;
        if (hadDown) this.onPressChange?.(null);
        const p = downOn ?? this.panelAt(e.clientX, e.clientY);
        if (!p) return;
        ctrl.stopPropagation();
        input(p.id, { kind: "up", ...local(p, e), button: btn(e.button), mods: modsOf(e) });
      }, -10),
      bus.onWheel((e: WheelEvent, ctrl: InputEventControl) => {
        const p = this.panelAt(e.clientX, e.clientY);
        if (!p) return;
        ctrl.stopPropagation();
        const z = this.effZoom(p);
        const c = local(p, e);
        const dx = e.deltaX / z, dy = e.deltaY / z;
        // A non-finite delta (bad zoom, NaN event) poisons the doc's scroll
        // offset permanently — drop the event rather than wedge the panel.
        if (!(z > 0) || !Number.isFinite(dx) || !Number.isFinite(dy) ||
            !Number.isFinite(c.x) || !Number.isFinite(c.y)) return;
        if (p.spec.onWheel?.({ ...c, deltaX: dx, deltaY: dy, mods: modsOf(e) }) === true) return;
        input(p.id, { kind: "wheel", ...c, deltaX: dx, deltaY: dy, mods: modsOf(e) });
      }, -10),
      bus.onKeyDown((e: KeyboardEvent, ctrl: InputEventControl) => {
        const p = this.focusedPanel ? this.panels.get(this.focusedPanel) : null;
        if (!p) return;
        // Only eat keys while a text-editable element holds focus — otherwise
        // app hotkeys stay live even when a panel is focused.
        if (p.editing) ctrl.stopPropagation();
        input(p.id, { kind: "key", down: true, key: e.key, code: e.code, mods: modsOf(e) });
      }, -10),
      bus.onKeyUp((e: KeyboardEvent, ctrl: InputEventControl) => {
        const p = this.focusedPanel ? this.panels.get(this.focusedPanel) : null;
        if (!p) return;
        if (p.editing) ctrl.stopPropagation();
        input(p.id, { kind: "key", down: false, key: e.key, code: e.code, mods: modsOf(e) });
      }, -10),
    );

    // Text insertion is commit-shaped, not keydown-shaped: winit delivers
    // printable text as TEXTINPUT after keydown and IME output as Commit,
    // while preedit carries the live marked composition. Routing insertion
    // through these events keeps ordinary keys, dead keys, and CJK composition
    // on one path and prevents raw composition keystrokes from appearing in
    // the editor before the commit.
    const win = (globalThis as {
      window?: {
        addEventListener?(type: string, listener: (ev: any) => void): void;
        removeEventListener?(type: string, listener: (ev: any) => void): void;
      };
    }).window;
    if (win?.addEventListener && win.removeEventListener) {
      const editingPanel = () => {
        const p = this.focusedPanel ? this.panels.get(this.focusedPanel) : null;
        return p?.editing ? p : null;
      };
      const onTextInput = (ev: { text?: unknown }) => {
        const p = editingPanel();
        if (!p || typeof ev.text !== "string" || ev.text.length === 0) return;
        // Native key text can carry editor control characters (Backspace/Delete)
        // on stacks where the platform shim did not filter them. They are editing
        // commands, never insertable text — strip them defensively here too.
        let text = "";
        for (let i = 0; i < ev.text.length; i++) {
          const code = ev.text.charCodeAt(i);
          if (code >= 0x20 && (code < 0x7f || code > 0x9f)) text += ev.text[i];
        }
        if (text.length === 0) return;
        input(p.id, { kind: "imeCommit", text });
      };
      const onImePreedit = (ev: { text?: unknown; cursorStart?: unknown; cursorEnd?: unknown }) => {
        const p = editingPanel();
        if (!p || typeof ev.text !== "string") return;
        input(p.id, {
          kind: "imePreedit",
          text: ev.text,
          cursorStart: typeof ev.cursorStart === "number" ? ev.cursorStart : null,
          cursorEnd: typeof ev.cursorEnd === "number" ? ev.cursorEnd : null,
        });
      };
      win.addEventListener("textinput", onTextInput);
      win.addEventListener("imepreedit", onImePreedit);
      this.unsubInput.push(() => {
        win.removeEventListener?.("textinput", onTextInput);
        win.removeEventListener?.("imepreedit", onImePreedit);
      });
    }
  }

  private pointerDownOn: string | null = null;

  /** Topmost interactive panel whose rect contains (x, y) — rect-based
   *  capture gating. Non-interactive overlays (`interactive:false`) are
   *  skipped so pointer events fall through to panels beneath them. */
  private panelAt(x: number, y: number): Panel | null {
    const sorted = this.sortedPanels();
    for (let i = sorted.length - 1; i >= 0; i--) {
      const p = sorted[i]!;
      if (p.spec.interactive === false) continue;
      const r = p.rect;
      if (x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h) return p;
    }
    return null;
  }

  /** Handle for the topmost interactive panel at screen (x, y), or null.
   *  Public sibling of `panelAt` for virtual-pointer routing. */
  panelAtHandle(x: number, y: number): UiPanelHandle | null {
    const p = this.panelAt(x, y);
    return p ? this.handleFor(p) : null;
  }

  private sortedPanels(): Panel[] {
    return this.order
      .map((id) => this.panels.get(id)!)
      .filter(Boolean)
      .sort((a, b) => a.z - b.z);
  }

  // ── Backend messages ──

  private handleMessage(m: WorkerToUi): void {
    switch (m.type) {
      case "bind": {
        const p = this.panels.get(m.id);
        if (!p) return;
        p.sab = m.buf;
        p.sabI32 = new Int32Array(m.buf);
        // Fresh buffer — its seqlock restarts at 0, so reset the dedupe
        // state or the stale lastSeq could suppress real uploads.
        p.lastSeq = 0;
        p.lastRect = null;
        // gpuFallback binds mean the worker dropped GPU-direct delivery —
        // resume host-side uploads. Plain binds just keep p.sab current so
        // fallback is instant when needed.
        if (m.gpuFallback === true) {
          p.gpuBound = false;
          p.boundPtr = null;
          p.boundBindSerial = null;
        }
        break;
      }
      case "gpuReady": {
        this.gpuReady = m.ok;
        log.debug("html-ui", `doc backend: ${this.backend.kind}${m.ok ? " (gpu-direct)" : ""}`);
        if (m.ok) {
          this.panels.forEach((p) => this.bindPanelTex(p));
        }
        break;
      }
      case "gpuDetached": {
        this.gpuDetachAcked = true;
        this.gpuDetachResolve?.();
        if (this.terminating) this.disposeBackend();
        break;
      }
      case "watched": {
        const p = this.panels.get(m.id);
        if (!p) return;
        Object.assign(p.trackedRects, m.rects);
        // Rect consumers are compositors — a moved rect is their damage.
        this.markDirty();
        break;
      }
      case "texAck": {
        // The worker destroyed this alias. The ack is bookkeeping only — the
        // host never dereferences alias handles, and host textures no longer
        // wait on it — but a live ack must release the bind suppression so a
        // later bind can be posted. Match the serial as well as the handle:
        // the allocator can reuse a freed box address for a later alias.
        const ptr = BigInt(m.texPtr);
        const p = this.panels.get(m.id);
        if (p) {
          if (p.postedBindPtr === ptr && p.postedBindSerial === m.bind) {
            p.postedBindPtr = null;
            p.postedBindSerial = null;
            p.postedBindSrcPtr = null;
          }
          if (p.boundPtr === ptr && p.boundBindSerial === m.bind) {
            p.boundPtr = null;
            p.boundBindSerial = null;
            p.gpuBound = false;
          }
        }
        break;
      }
      case "caret": {
        const p = this.panels.get(m.id);
        if (!p) return;
        p.caret = m.caret;
        if (p.editing && this.imeArmed && p.caret) this.setImeRectFromDocRect(p, p.caret);
        this.markDirty();
        break;
      }
      case "frame": {
        const p = this.panels.get(m.id);
        if (process.env.DD_UI_TRACE_FRAMES === "1") {
          log.info("html-ui", `frame ${m.id} x=${m.x} y=${m.y} w=${m.w} h=${m.h} pw=${m.pw} ph=${m.ph} seq=${m.seq ?? "-"} gpu=${m.gpu === true}${m.texPtr !== undefined ? ` tex=${m.texPtr}` : ""}`);
        }
        if (!p) return;
        p.caret = m.caret ?? null;
        if (p.editing && this.imeArmed && p.caret) this.setImeRectFromDocRect(p, p.caret);
        if (m.gpu === true) {
          // GPU-direct: the worker already wrote the dirty rect into the
          // aliased panel texture — nothing to upload when it's the live
          // binding. A mismatched texPtr is usually just the old alias during
          // a bind transition; don't clone-and-post again while the current
          // source already has a bind in flight. If the worker rejects that
          // bind its texAck clears the suppression and a later mismatch does
          // repost, so the protocol still reconverges.
          this.markDirty();
          const cur = p.postedBindPtr;
          const hostTex = p.texture ? BigInt((p.texture as unknown as { ptr: number | bigint }).ptr) : null;
          const inFlight = cur !== null && hostTex !== null && p.postedBindSrcPtr === hostTex;
          const fp = m.texPtr !== undefined ? BigInt(m.texPtr) : null;
          const liveFrame = fp !== null && fp === cur && m.bind === p.postedBindSerial;
          if (!liveFrame) {
            if (p.gpuBound) { p.gpuBound = false; p.boundPtr = null; p.boundBindSerial = null; }
            if (!inFlight) {
              p.postedBindPtr = null;
              p.postedBindSerial = null;
              p.postedBindSrcPtr = null;
              this.bindPanelTex(p);
            }
            break;
          }
          // Confirmed: the worker uploads the displayed texture itself —
          // host-side SAB uploads stay skipped until the next fallback.
          p.gpuBound = true;
          p.boundPtr = fp;
          p.boundBindSerial = p.postedBindSerial;
          if (p.texW !== m.pw || p.texH !== m.ph) this.bindPanelTex(p);
          break;
        }
        if (m.seq !== undefined && m.stride !== undefined && p.sab && p.sabI32) {
          if (p.gpuBound) break; // stale seq frame — worker owns uploads now
          // Zero-copy path: the backend wrote the dirty rect into the shared
          // buffer. Skip when a poll already uploaded this emit (or a newer
          // frame covering its rect) — otherwise upload the message's
          // captured rect: superseded header entries still carry regions the
          // newest frame's rect may not cover.
          const r = p.lastRect;
          if (p.lastSeq >= m.seq && r &&
              m.x >= r.x && m.y >= r.y && m.x + m.w <= r.x + r.w && m.y + m.h <= r.y + r.h) break;
          this.uploadSabFrame(p, m.x, m.y, m.w, m.h, m.pw, m.ph, m.stride);
          break;
        }
        if (!m.pixels) break;
        this.ensureTexture(p, m.pw, m.ph);
        if (!p.texture) return;
        this.markDirty();
        this.device.queue.copyExternalImageToTexture(
          { source: { data: new Uint8Array(m.pixels), width: m.w, height: m.h } } as unknown as GPUCopyExternalImageSourceInfo,
          { texture: p.texture, origin: [m.x, m.y, 0] } as unknown as GPUCopyExternalImageDestInfo,
          { width: m.w, height: m.h },
        );
        break;
      }
      case "stats": {
        const stats = (globalThis as Record<string, unknown>).__ddUiStats ??= {};
        (stats as Record<string, UiDocStats>)[m.id] = {
          frames: m.frames, resolveMs: m.resolveMs, paintMs: m.paintMs,
          diffMs: m.diffMs, bytes: m.bytes, at: performance.now(),
        };
        if (UI_TRACE) {
          const mb = (m.bytes / 1048576).toFixed(1);
          log.info("html-ui", `doc ${m.id}: ${m.frames}f res=${m.resolveMs.toFixed(1)}ms paint=${m.paintMs.toFixed(1)}ms diff=${m.diffMs.toFixed(1)}ms up=${mb}MB`);
        }
        break;
      }
      case "events": {
        const p = this.panels.get(m.id);
        if (!p) return;
        m.events.forEach((ev) => {
          if (ev.t === "focus") p.editing = ev.g === "input" || ev.g === "textarea";
          else if (ev.t === "blur") p.editing = false;
          if (ev.t === "focus" || ev.t === "blur") this.syncIme(p, ev);
          p.handlers.forEach((fn) => fn(ev));
          if (ev.t === "click" && ev.d?.action) {
            const d = ev.d;
            (this.actionHandlers.get(d.action) ?? []).forEach((fn) => fn(d, ev));
          }
        });
        break;
      }
      case "a11y": {
        const p = this.panels.get(m.id);
        if (!p || !this.a11yBridge) return;
        p.a11yNodes = new Map(m.tree.nodes.map((entry) => {
          const props = entry[1]?.properties ?? {};
          const bounds = props.bounds && typeof props.bounds === "object" ? props.bounds as Record<string, unknown> : null;
          return [Number(entry[0]), {
            role: String(entry[1]?.role ?? "unknown"),
            scrollX: Number(props.scrollX ?? 0) || 0,
            scrollY: Number(props.scrollY ?? 0) || 0,
            width: bounds ? Math.max(0, Number(bounds.x1 ?? 0) - Number(bounds.x0 ?? 0)) : 0,
            height: bounds ? Math.max(0, Number(bounds.y1 ?? 0) - Number(bounds.y0 ?? 0)) : 0,
          } satisfies A11yNodeMeta] as [number, A11yNodeMeta];
        }));
        this.a11yBridge.setSource(
          m.id,
          m.tree,
          this.a11yGeometry(p),
          (action) => this.handleA11yAction(p, action),
        );
        if (this.focusedPanel === p.id) this.a11yBridge.setSourceFocus(p.id, true);
        break;
      }
      case "attr": {
        const fn = this.attrReqs.get(m.reqId);
        this.attrReqs.delete(m.reqId);
        fn?.(m.value);
        break;
      }
      case "rect": {
        const fn = this.rectReqs.get(m.reqId);
        this.rectReqs.delete(m.reqId);
        fn?.(m.rect);
        break;
      }
      case "nodes": {
        const fn = this.nodesReqs.get(m.reqId);
        this.nodesReqs.delete(m.reqId);
        fn?.(m.nodes);
        break;
      }
      case "rects": {
        const fn = this.rectsReqs.get(m.reqId);
        this.rectsReqs.delete(m.reqId);
        fn?.(m.rects);
        break;
      }
      case "focused": {
        const fn = this.focusedReqs.get(m.reqId);
        this.focusedReqs.delete(m.reqId);
        fn?.(m.node);
        break;
      }
      case "navNodes": {
        const fn = this.navReqs.get(m.reqId);
        this.navReqs.delete(m.reqId);
        fn?.(m.nodes);
        break;
      }
      case "error": log.error("html-ui", `doc ${m.id} backend error: ${m.message}`); break;
      case "ready": {
        this.caps.incrementalDom = m.caps?.incrementalDom === true;
        this.caps.caretRect = m.caps?.caretRect === true;
        this.caps.accessibility = m.caps?.accessibility === true;
        this.caps.ime = m.caps?.ime === true;
        if (this.a11yBridge && !this.caps.accessibility) {
          this.send({ type: "accessibility", enabled: false });
          log.warn("html-ui", "blitz cdylib lacks dd_osr_accessibility_tree — accessibility bridge inactive");
        }
        break;
      }
    }
  }

  /** Upload one dirty rect straight out of the panel's bound SAB, seqlock
   *  verified. Records lastSeq/lastRect so the poll path and late "frame"
   *  messages don't re-upload the same content. */
  private uploadSabFrame(p: Panel, x: number, y: number, w: number, h: number, pw: number, ph: number, stride: number): void {
    if (p.gpuBound) return; // the worker uploads directly — don't race it
    const i32 = p.sabI32!;
    const seq0 = Atomics.load(i32, 0);
    // seq0 === 0 → bound but nothing emitted yet; odd → write in progress.
    // A frame message implies a write, so ask for a re-emit; the poll path
    // skips both cases itself and just retries next frame.
    if (seq0 === 0 || (seq0 & 1) !== 0) { this.send({ type: "refresh", id: p.id }); return; }
    if (w <= 0 || h <= 0) return;
    this.ensureTexture(p, pw, ph);
    if (!p.texture) return;
    this.device.queue.writeTexture(
      { texture: p.texture, origin: [x, y, 0] },
      p.sab as unknown as GPUAllowSharedBufferSource,
      { offset: 64 + y * stride + x * 4, bytesPerRow: stride, rowsPerImage: h },
      { width: w, height: h, depthOrArrayLayers: 1 },
    );
    // Torn read (a newer write started mid-upload) — ask for a re-emit.
    if (Atomics.load(i32, 0) !== seq0) { this.send({ type: "refresh", id: p.id }); return; }
    p.lastSeq = seq0;
    p.lastRect = { x, y, w, h };
    this.markDirty();
  }

  /** Poll bound SAB frame channels once per render frame and upload pending
   *  dirty rects directly — the worker's "frame" postMessage is delivered on
   *  a macrotask boundary, so waiting for it can cost a whole frame of lag
   *  when it lands behind a long renderFrame. The header only describes the
   *  newest emit; superseded dirty rects still arrive via their messages. */
  private pollSabFrames(): void {
    for (const p of this.panels.values()) {
      const i32 = p.sabI32;
      if (!i32 || !p.sab || p.gpuBound) continue;
      const seq0 = Atomics.load(i32, 0);
      if (seq0 === 0 || (seq0 & 1) !== 0 || seq0 === p.lastSeq) continue;
      const x = i32[1], y = i32[2], w = i32[3], h = i32[4];
      const pw = i32[5], ph = i32[6], stride = i32[8];
      this.uploadSabFrame(p, x, y, w, h, pw, ph, stride);
    }
  }

  /**
   * Create (or recreate) the panel texture and post it to the worker as a
   * borrowed upload target. No-op when the worker's attach hasn't resolved
   * or a bind for the same texture is already in flight/confirmed. Host
   * uploads keep flowing until a gpu:true frame proves the worker is
   * writing the displayed texture — an ignored bind is a no-op, never a
   * deadlock. Raster dims are always rect*scale — the doc's layout height
   * may exceed the display rect for scrollable views (docH).
   */
  private bindPanelTex(p: Panel): void {
    if (!this.gpuReady || this.backend.kind !== "worker") return;
    // docW/docH are layout-px overrides: they scale by zoom like the doc.
    const pw = Math.max(1, Math.round((p.docW !== null ? p.docW * this.effZoom(p) : p.rect.w) * p.scale));
    const ph = Math.max(1, Math.round((p.docH !== null ? p.docH * this.effZoom(p) : p.rect.h) * p.scale));
    this.ensureTexture(p, pw, ph);
    if (!p.texture) return;
    const srcPtr = BigInt((p.texture as unknown as { ptr: number | bigint }).ptr);
    if (p.postedBindPtr !== null && p.postedBindSrcPtr === srcPtr) return;
    const share = getNativeHost()?.gpuShare;
    const alias = share?.cloneTextureForWorker?.(p.texture);
    if (!alias) {
      // cloneTextureForWorker was present at attach time but the native call
      // failed — stay on the SAB upload path instead of borrowing unsafely.
      this.gpuReady = false;
      log.warn("html-ui", "GPU-direct disabled: platform library cannot clone texture handles");
      return;
    }
    const bind = this.nextBindSerial++;
    if (!this.send({ type: "texBind", id: p.id, texPtr: alias.ptr, bind, w: pw, h: ph, format: "rgba8unorm" })) {
      alias.destroy();
      return;
    }
    alias.transfer();
    p.postedBindPtr = BigInt(alias.ptr);
    p.postedBindSerial = bind;
    p.postedBindSrcPtr = srcPtr;
  }

  /**
   * Release a panel texture. Workers never borrow this host handle — their
   * write target is an independently owned alias cloned while the texture
   * was live — so replacement cannot leave a worker dereferencing the box.
   */
  private retireTexture(p: Panel): void {
    const t = p.texture;
    p.texture = null;
    t?.destroy();
  }

  private ensureTexture(p: Panel, w: number, h: number): void {
    if (p.texture && p.texW === w && p.texH === h) return;
    this.markDirty(); // texture swap — the quad rebinds to fresh storage
    this.retireTexture(p);
    const tw = Math.max(1, w), th = Math.max(1, h);
    p.texture = this.device.createTexture({
      size: { width: tw, height: th },
      format: "rgba8unorm",
      // STORAGE_BINDING lets the ui worker shade the doc's vello scene
      // straight into this texture (wgpu_shim_vello_render); rgba8unorm is
      // a mandatory storage format so no adapter check is needed. The
      // CPU-path COPY_DST uploads are unaffected. No viewFormats — wgpu
      // rejects srgb-format views on storage textures, so the blit pass
      // samples through the unorm base view (srgbView unset: doc bytes
      // are already display-encoded).
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.STORAGE_BINDING,
    } as GPUTextureDescriptor);
    // Zero-fill — dirty-rect uploads only cover painted regions, so
    // un-painted texels (e.g. transparent spacers in overlay docs) would
    // otherwise composite uninitialized garbage over panels beneath.
    this.device.queue.writeTexture(
      { texture: p.texture },
      new Uint8Array(tw * th * 4),
      { bytesPerRow: tw * 4, rowsPerImage: th },
      { width: tw, height: th, depthOrArrayLayers: 1 },
    );
    p.texW = w;
    p.texH = h;
    if (!p.ubo) p.ubo = this.blit.createUbo();
    p.bindGroup = this.blit.createBindGroup(p.texture, p.ubo, "rgba8unorm");
  }

  private send(msg: Parameters<DocBackend["post"]>[0], transfer?: Transferable[]): boolean {
    try {
      this.backend.post(msg, transfer);
      return true;
    } catch (err) {
      log.error("html-ui", `backend.post threw for ${msg.type}: ${err}`);
      return false;
    }
  }
}

function btn(b?: number): "left" | "middle" | "right" {
  return b === 2 ? "right" : b === 1 ? "middle" : "left";
}
