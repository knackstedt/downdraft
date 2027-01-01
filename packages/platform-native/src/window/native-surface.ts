// ============================================================================
// native-surface.ts — HTMLCanvasElement-compatible surface backed by winit + wgpu
//
// Implements the subset of HTMLCanvasElement that the engine's SurfaceManager
// and CanvasResizeWatcher need:
//   - width / height properties
//   - getContext("webgpu") → returns a NativeCanvasContext
//   - addEventListener / removeEventListener
//   - clientWidth / clientHeight
//
// The NativeCanvasContext implements GPUCanvasContext:
//   - configure({ device, format, ... })
//   - getCurrentTexture() → returns the swapchain texture
//   - unconfigure()
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { MiniEventTarget } from "../dom/mini-event-target";
import type { ptr } from "../ffi/ffi-adapter";
import { formatName, parseFormat } from "../gpu/enums";
import type { WgpuDevice } from "../gpu/wgpu-device";
import { wgpu } from "../gpu/wgpu-ffi";
// Direct import, not the wgpu-wrapper barrel — that barrel drags the whole
// wgpu-device/encoder graph (seconds of dev transform) into the early-host
// window path for one runtime class.
import { WgpuTexture } from "../gpu/wgpu-resources";
import { encodePNG } from "../screenshot/screenshot";

const log = createLogger("info");

// WGPUSurfaceGetCurrentTextureStatus (webgpu.h) + the wgpu-native extension.
const SURFACE_TEX_TIMEOUT = 3;
const SURFACE_TEX_OUTDATED = 4;
const SURFACE_TEX_LOST = 5;
const SURFACE_TEX_ERROR = 6;
const SURFACE_TEX_OCCLUDED = 0x00030001;

// Note: no `implements GPUCanvasContext` — @webgpu/types brands the interface
// (declare const __brand), so structural conformance is impossible. Conformance
// is enforced at the boundary instead.
export class NativeCanvasContext {
  private surfacePtr: ptr = 0;
  private device: WgpuDevice | null = null;
  private format: GPUTextureFormat = "bgra8unorm";
  private usage: number = 0x0010 | 0x0001; // RENDER_ATTACHMENT | COPY_SRC (for screenshots)
  private presentMode: number = 0; // FIFO (vsync)
  /** Requested size — what resize() last delivered. */
  private width: number = 0;
  private height: number = 0;
  /** Size the native swapchain was last configured with. */
  private configuredWidth: number = 0;
  private configuredHeight: number = 0;
  private configured: boolean = false;
  private currentTexture: WgpuTexture | null = null;
  /** Reused acquire out-param — was a fresh BigUint64Array per acquire. */
  private readonly acquireOut = new BigUint64Array(1);
  // Consecutive acquire failures — throttled logging, and lets callers
  // distinguish a transient failure from a wedged swapchain.
  private acquireFailures = 0;
  private lastAcquireDebugLog = -Infinity;
  private lastAcquireWarnLog = -Infinity;
  // Frame-acquire failure rate, aggregated into 250ms buckets over a rolling
  // 5s window. Isolated drops are compositor noise; a sustained ≥10% failure
  // rate is rendering health signal and deserves a warning.
  private static readonly ACQUIRE_RATE_BUCKET_MS = 250;
  private static readonly ACQUIRE_RATE_BUCKETS = 20;
  private static readonly ACQUIRE_RATE_WINDOW_MS = 5000;
  private static readonly ACQUIRE_WARN_FAILURE_RATE = 0.10;
  private static readonly ACQUIRE_WARN_MIN_COVERAGE_MS = 2000;
  private static readonly ACQUIRE_WARN_MIN_FAILURES = 2;
  private readonly acquireRateBucketIds = new Float64Array(NativeCanvasContext.ACQUIRE_RATE_BUCKETS).fill(-1);
  private readonly acquireRateAttempts = new Uint16Array(NativeCanvasContext.ACQUIRE_RATE_BUCKETS);
  private readonly acquireRateFailures = new Uint16Array(NativeCanvasContext.ACQUIRE_RATE_BUCKETS);
  private readonly acquireRateSnapshot = { attempts: 0, failures: 0, coverageMs: 0, rate: 0 };
  // Dead-surface backoff — see the outdated/lost arm in getCurrentTexture.
  private lastHealConfigureMs = 0;
  // Swapchain-dead escalation — when reconfiguring at the real extent still
  // can't acquire (the window's drawable was recreated under the surface),
  // onSwapchainDead recreates the whole VkSurface. Bounded per wedge
  // episode so a genuinely-gone window doesn't churn native surfaces.
  private deadHealCount = 0;
  private lastDeadHealMs = -Infinity;
  private static loggedFirstAcquire = false;

  /** Host truth source: the window's real extent (winit inner_size). Used to
   *  self-heal a swapchain wedged on a stale requested size — see the
   *  Outdated/Lost streak path in getCurrentTexture. */
  extentSource?: () => { width: number; height: number } | null;
  /** Fired when a sustained acquire-failure streak forces the requested size
   *  to the real window extent — the surface uses it to re-sync its JS-side
   *  dims and re-fire "resize" so the renderer's watcher converges too. */
  onExtentAdopted?: (width: number, height: number) => void;
  /** Fired when even a correctly-sized swapchain keeps failing to acquire —
   *  the VkSurface itself is presumed dead and should be recreated. */
  onSwapchainDead?: () => void;

  constructor(surfacePtr: ptr) {
    this.surfacePtr = surfacePtr;
  }

  configure(config: GPUCanvasConfiguration): void {
    // An acquired-but-unpresented texture belongs to the previous
    // configuration — drop it before touching the swapchain.
    this.dropCurrentTexture();
    this.device = config.device as unknown as WgpuDevice;
    this.format = config.format;
    this.usage = config.usage ?? (0x0010 | 0x0001); // RENDER_ATTACHMENT | COPY_SRC
    this.configured = true;
    this.applyConfigure();
  }

  /** Push the current requested size + config into the native swapchain. */
  private applyConfigure(): void {
    if (!this.device || !this.surfacePtr) return;
    const w = Math.max(1, this.width);
    const h = Math.max(1, this.height);
    // configure() validates the format against the surface's capability
    // list — the desktop default (bgra8unorm) is absent on Android (Adreno
    // offers Rgba8*/Rgba16Float/Rgb10a2 only). Pick the first candidate the
    // surface actually supports; fall back to the surface's own preferred.
    const candidates = new Uint32Array([
      parseFormat(this.format),
      parseFormat("rgba8unorm"),
      parseFormat("rgba8unorm-srgb"),
      parseFormat("bgra8unorm"),
      parseFormat("bgra8unorm-srgb"),
    ]);
    const formatNum = wgpu.wgpu_shim_surface_pick_format(
      this.surfacePtr,
      this.device.adapterPtr,
      candidates as any,
      candidates.length,
    );
    if (!formatNum) {
      throw new Error(`surface reports no usable texture format (adapterPtr=${this.device.adapterPtr})`);
    }
    // Reflect the ACTUAL format — renderers read getFormat() for pipeline
    // targets, and a Bgra-requested surface on Android configures as Rgba.
    if (formatNum !== parseFormat(this.format)) {
      this.format = formatName(formatNum);
    }
    try {
      wgpu.wgpu_shim_surface_configure(
        this.surfacePtr,
        this.device.ptr,
        formatNum,
        this.usage,
        w,
        h,
        this.presentMode,
      );
      this.configuredWidth = w;
      this.configuredHeight = h;
    } catch (e) {
      // A failed configure must not tear down the context — the next acquire
      // retries the same reconfigure.
      log.error("surface", `surface configure failed (${w}x${h}): ${e}`);
    }
  }

  /** The format passed to the most recent configure() call. */
  getFormat(): GPUTextureFormat | null {
    return this.configured ? this.format : null;
  }

  /**
   * The device from the most recent configure() call. Renderers may create
   * their own device (AppRenderer.init does) and reconfigure the surface —
   * readback/copy machinery MUST use this device, not the host's, or the
   * copy validates as cross-device usage and panics wgpu-native.
   */
  getDevice(): WgpuDevice | null {
    return this.device;
  }

  unconfigure(): void {
    // Destroy any acquired-but-unpresented surface texture first — releasing
    // the surface while a SurfaceTexture is alive panics in wgpu-hal
    // ("destroy a SwapchainAcquireSemaphore that is still in use").
    this.dropCurrentTexture();
    if (this.configured && this.surfacePtr) {
      try { wgpu.wgpu_shim_surface_unconfigure(this.surfacePtr); } catch { /* best-effort */ }
    }
    this.configured = false;
    this.configuredWidth = 0;
    this.configuredHeight = 0;
    this.device = null;
  }

  /**
   * Repoint this context at a new native surface — Android resume after the
   * OS destroyed the previous ANativeWindow. The old surface is already
   * released on the Rust side; we keep device/format/usage so the next
   * acquire lazily reconfigures the fresh swapchain (configured dims are
   * zeroed, forcing applyConfigure through the normal deferred path).
   * surfacePtr=0 = suspended — getCurrentTexture() then returns null.
   */
  rebindSurface(surfacePtr: ptr): void {
    this.dropCurrentTexture();
    this.surfacePtr = surfacePtr;
    this.configuredWidth = 0;
    this.configuredHeight = 0;
  }

  /** Release the outstanding surface texture (if any) without presenting. */
  private dropCurrentTexture(): void {
    try { (this.currentTexture as any)?.destroy?.(); } catch { /* best-effort */ }
    this.currentTexture = null;
  }

  /** Record one frame-acquire outcome and snapshot the rolling failure rate. */
  private recordAcquireOutcome(failed: boolean) {
    const now = performance.now();
    const bucketCount = NativeCanvasContext.ACQUIRE_RATE_BUCKETS;
    const bucket = Math.floor(now / NativeCanvasContext.ACQUIRE_RATE_BUCKET_MS);
    const slot = bucket % bucketCount;

    if (this.acquireRateBucketIds[slot] !== bucket) {
      this.acquireRateBucketIds[slot] = bucket;
      this.acquireRateAttempts[slot] = 0;
      this.acquireRateFailures[slot] = 0;
    }
    this.acquireRateAttempts[slot]++;
    if (failed) this.acquireRateFailures[slot]++;

    let attempts = 0;
    let failures = 0;
    let oldestLiveBucket = Infinity;
    for (let i = 0; i < bucketCount; i++) {
      const age = bucket - this.acquireRateBucketIds[i];
      if (age >= 0 && age < bucketCount) {
        attempts += this.acquireRateAttempts[i];
        failures += this.acquireRateFailures[i];
        oldestLiveBucket = Math.min(oldestLiveBucket, this.acquireRateBucketIds[i]);
      }
    }
    const snapshot = this.acquireRateSnapshot;
    snapshot.attempts = attempts;
    snapshot.failures = failures;
    snapshot.coverageMs = Math.max(0, now - oldestLiveBucket * NativeCanvasContext.ACQUIRE_RATE_BUCKET_MS);
    snapshot.rate = failures / Math.max(1, attempts);
    return snapshot;
  }

  getCurrentTexture(): WgpuTexture | null {
    if (!this.configured || !this.surfacePtr || !this.device) return null;

    // Return cached texture if we already acquired one this frame.
    // wgpu-native only allows one outstanding surface texture at a time;
    // calling getCurrentTexture again before present() is a validation error.
    if (this.currentTexture) return this.currentTexture;

    // Deferred resize — the swapchain is rebuilt here, at acquire time, so a
    // storm of native resize events costs at most one reconfigure per frame and
    // a reconfigure can never land while a surface texture is outstanding.
    if (this.width !== this.configuredWidth || this.height !== this.configuredHeight) {
      // Same dead-surface backoff as the outdated/lost arm below — a
      // configure that keeps failing leaves the dims unlatched, so this
      // block would otherwise re-run at frame rate forever.
      if (this.acquireFailures < 8 || performance.now() - this.lastHealConfigureMs > 500) {
        this.lastHealConfigureMs = performance.now();
        this.applyConfigure();
      }
      // applyConfigure can no-op (no device/surface) or fail internally —
      // configuredWidth/Height only latch on success. Acquiring while the
      // native side is still unconfigured panics inside wgpu.
      if (this.width !== this.configuredWidth || this.height !== this.configuredHeight) {
        return null;
      }
    }

    // Outdated/Lost acquire statuses mean the swapchain needs a reconfigure —
    // retry once after pushing the config. Timeout/Occluded/Error are
    // transient (minimized window, compositor busy): bail and let the next
    // frame retry rather than blocking the loop on a wedged swapchain.
    for (let attempt = 0; attempt < 2; attempt++) {
      const status = wgpu.wgpu_shim_surface_get_current_texture(this.surfacePtr, this.acquireOut as any);
      const texPtr = this.acquireOut[0];

      if (texPtr !== 0n) {
        this.recordAcquireOutcome(false);
        if (!NativeCanvasContext.loggedFirstAcquire) {
          NativeCanvasContext.loggedFirstAcquire = true;
          log.debug("surface", `first swapchain acquire ok — fmt=${this.format} ${this.width}x${this.height}`);
          // A presented frame proves the GPU stack healthy — disarm the
          // hardware-boot crash sentinel (see gpu/adapter-policy.ts).
          try { (globalThis as { __ddGpuBootHealthy?: () => void }).__ddGpuBootHealthy?.(); }
          catch { /* best-effort */ }
        }
        this.acquireFailures = 0;
        this.deadHealCount = 0;
        this.lastDeadHealMs = -Infinity;
        this.currentTexture = new WgpuTexture(texPtr, {
          size: { width: this.width, height: this.height },
          format: this.format,
          usage: this.usage,
        });
        this.currentTexture.__ddWritten = false;
        return this.currentTexture;
      }

      if ((status === SURFACE_TEX_OUTDATED || status === SURFACE_TEX_LOST) && attempt === 0) {
        // A surface whose window is gone rejects acquires forever — at frame
        // rate this arm re-runs surface_configure on a dead drawable
        // continuously, and each attempt allocates native swapchain state.
        // The first few failures stay immediate so legit outdated/lost
        // recovery (resize, suspend-resume) still heals in one frame; a
        // persistent streak backs off to 2/s until teardown lands.
        if (this.acquireFailures < 8 || performance.now() - this.lastHealConfigureMs > 500) {
          this.lastHealConfigureMs = performance.now();
          this.applyConfigure();
          continue;
        }
      }

      // An Error status means the native side rejected the acquire — with the
      // configured-surface guard in the shim that includes "not configured"
      // (e.g. a configure that panicked internally). Clear the latched dims
      // so the next frame re-runs applyConfigure instead of trusting them.
      if (status === SURFACE_TEX_ERROR) {
        this.configuredWidth = 0;
        this.configuredHeight = 0;
      }

      this.acquireFailures++;
      // Self-heal: a persistent Outdated/Lost streak means the configured
      // swapchain extent ≠ the window's real extent — reconfiguring the same
      // wrong size retries forever (stale requested dims, a missed resize,
      // a DPI-scale divergence). After a few failed frames adopt the host's
      // real window extent; the deferred path reconfigures it next acquire.
      if ((status === SURFACE_TEX_OUTDATED || status === SURFACE_TEX_LOST) && this.acquireFailures === 4) {
        const ext = this.extentSource?.();
        if (ext && ext.width > 0 && ext.height > 0 &&
            (ext.width !== this.width || ext.height !== this.height)) {
          log.warn("surface", `adopting real window extent ${ext.width}x${ext.height} after repeated acquire failures (requested ${this.width}x${this.height})`);
          this.resize(ext.width, ext.height);
          this.onExtentAdopted?.(ext.width, ext.height);
        }
      }
      // Escalate: the streak survived extent adoption (or the requested
      // size already matched) — a same-size reconfigure can't heal a
      // surface whose drawable died underneath it (X11 window recreation,
      // maximize fullscreen transitions). Recreate the VkSurface; capped
      // and spaced so a permanently dead window doesn't allocate forever.
      if ((status === SURFACE_TEX_OUTDATED || status === SURFACE_TEX_LOST)
          && this.acquireFailures >= 12
          && this.deadHealCount < 3
          && performance.now() - this.lastDeadHealMs > 1500) {
        this.lastDeadHealMs = performance.now();
        this.deadHealCount++;
        log.warn("surface", `acquire still failing after ${this.acquireFailures} frames — recreating the wgpu surface`);
        try { this.onSwapchainDead?.(); } catch (e) { log.error("surface", `surface recreation failed: ${e}`); }
      }
      // Isolated drops are routine compositor noise — keep them at debug.
      // Escalate only when failures make up a sustained fraction of frame
      // production; a minimized/occluded window otherwise spams either level
      // at frame rate for the entire occlusion.
      const rate = this.recordAcquireOutcome(true);
      const sustained = rate.failures >= NativeCanvasContext.ACQUIRE_WARN_MIN_FAILURES
        && rate.coverageMs >= NativeCanvasContext.ACQUIRE_WARN_MIN_COVERAGE_MS
        && rate.rate >= NativeCanvasContext.ACQUIRE_WARN_FAILURE_RATE;
      const now = performance.now();
      const name = status === SURFACE_TEX_TIMEOUT ? "timeout"
        : status === SURFACE_TEX_OCCLUDED ? "occluded"
        : status === SURFACE_TEX_ERROR ? "error"
        : status === SURFACE_TEX_OUTDATED ? "outdated"
        : status === SURFACE_TEX_LOST ? "lost"
        : `status ${status}`;
      if (sustained) {
        if (now - this.lastAcquireWarnLog > 5000) {
          this.lastAcquireWarnLog = now;
          const pct = (rate.rate * 100).toFixed(1);
          const windowSec = NativeCanvasContext.ACQUIRE_RATE_WINDOW_MS / 1000;
          log.warn("surface",
            `sustained getCurrentTexture failures (${name}) — ${rate.failures}/${rate.attempts} frame acquires failed in the last ${windowSec}s (${pct}%) — skipping frame (streak ${this.acquireFailures})`);
        }
      } else if (this.acquireFailures === 1 || now - this.lastAcquireDebugLog > 5000) {
        this.lastAcquireDebugLog = now;
        log.debug("surface", `getCurrentTexture failed (${name}) — skipping frame (streak ${this.acquireFailures})`);
      }
      return null;
    }
    return null;
  }

  /** The frame's already-acquired surface texture, without triggering an
   *  acquire — lets overlay passes (UI composites) join an in-flight frame
   *  instead of starting one. See RenderSurfaceContext.peekCurrentTexture. */
  peekCurrentTexture(): WgpuTexture | null {
    return this.currentTexture;
  }

  // ── Pre-present hooks ──
  // One-shot callbacks fired inside present(), while the surface texture is
  // still acquired-and-unpresented — the ONLY point where reading the
  // swapchain texture is guaranteed valid. Screenshot/readback consumers
  // (canvas.toBlob, downdraft.captureFrame, MCP capture_screenshot) defer
  // their copy here instead of racing the render loop.
  private prePresentHooks: Array<() => void> = [];

  /** Register a one-shot callback fired just before the next present().
   *  Returns an unsubscribe function. */
  onBeforePresent(cb: () => void): () => void {
    this.prePresentHooks.push(cb);
    return () => {
      const i = this.prePresentHooks.indexOf(cb);
      if (i >= 0) this.prePresentHooks.splice(i, 1);
    };
  }

  present(): void {
    // Nothing acquired this frame → nothing to present. Apps with
    // dirty-tracking skip all render work on idle frames
    // and rely on the canvas retaining the last presented frame. Calling
    // wgpuSurfacePresent without an outstanding surface texture presents
    // an empty swapchain image (black), so skip it — and keep pre-present
    // hooks queued for the next frame that actually draws.
    if (!this.currentTexture) return;
    // Acquired but never written (e.g. AppRenderer acquired the texture
    // for a viewport, then the app's dirty-tracking skipped all draws).
    // Presenting it would show a blank frame — skip the present so the
    // swapchain retains the last real frame. Keep the texture outstanding:
    // the next getCurrentTexture() returns it, a later frame can still
    // draw into it, and pre-present hooks stay queued for a real frame.
    if (!this.currentTexture.__ddWritten) return;
    // Run pending pre-present work (e.g. screenshot copies) while the
    // texture is still valid — submissions queued here precede the present.
    if (this.prePresentHooks.length > 0) {
      const hooks = this.prePresentHooks.splice(0);
      hooks.forEach((cb) => {
        try { cb(); } catch (e) { log.error("surface", `pre-present hook error: ${e}`); }
      });
    }
    if (this.surfacePtr) {
      wgpu.wgpu_shim_surface_present(this.surfacePtr);
    }
    // Release the acquired texture's native handle — present() consumes the
    // swapchain SurfaceTexture on the Rust side, but the boxed Texture clone
    // handed to JS stays alive until released. Without this every frame's
    // surface texture keeps its wgpu registry id forever, the id space
    // ratchets up, and wgpu's index-keyed tracker Vecs grow without bound.
    try { this.currentTexture?.destroy?.(); } catch { /* best-effort */ }
    // Clear the cached texture — the next getCurrentTexture() will acquire a new one
    this.currentTexture = null;
  }

  resize(width: number, height: number): void {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    // The previously acquired surface texture is stale after a resize —
    // destroy it so getCurrentTexture() re-acquires at the new size.
    this.dropCurrentTexture();
    // NOTE: no wgpuSurfaceConfigure here. The swapchain rebuild is deferred
    // to the next getCurrentTexture() — the native loop delivers a resize event per
    // pixel during drags (and a burst on maximize), and each eager
    // reconfigure tore down + recreated the whole swapchain mid-storm,
    // which is what wedged the GPU in practice.
  }
}

export class NativeSurface extends MiniEventTarget {
  private _width: number;
  private _height: number;
  /** CSS layout px — the window's logical extent. Independent of the
   *  backing-buffer dims (_width/_height), matching HTMLCanvasElement
   *  semantics where clientWidth is layout and width is the buffer.
   *  Updated on real window resizes and construction, NOT on
   *  `canvas.width=` buffer sizing — otherwise `clientWidth * dpr`
   *  (the standard HiDPI sizing idiom) feeds back into clientWidth and
   *  the swapchain shrinks/grows every frame when scaleFactor ≠ dpr. */
  private _cssWidth: number;
  private _cssHeight: number;
  /** Physical window px extent — input events (winit Touch/CursorMoved are
   *  PhysicalPosition) arrive in this space. Engine UI consumers (html-ui
   *  rects, compositor blits, hit tests) work in backing-buffer px, which
   *  diverges when the app's dpr cap sits below the display scaleFactor
   *  (Android: buffer 2635 vs window 2800 — a ~6% pointer offset). */
  private _physWidth: number;
  private _physHeight: number;
  private context: NativeCanvasContext | null = null;
  private surfacePtr: ptr;
  private _pointerLocked = false;
  /** CSSStyleDeclaration stand-in — renderers set style props (opacity,
   *  cursor, imageRendering); all writes are no-ops on the native surface. */
  readonly style: Record<string, any> = {};
  /** Canvas id (renderers query element ids for multi-canvas setups). */
  id = "app-canvas";

  constructor(width: number, height: number, surfacePtr: ptr,
    scaleFactor?: () => number) {
    super();
    this._width = width;
    this._height = height;
    this._physWidth = width;
    this._physHeight = height;
    this.surfacePtr = surfacePtr;
    this.scaleFactor = scaleFactor;
    this._cssWidth = width / this.cssScale;
    this._cssHeight = height / this.cssScale;
    this.context = new NativeCanvasContext(surfacePtr);
    this.context.extentSource = () => {
      const win = (globalThis as { __nativeWindow?: { getWindowSize?: () => { width: number; height: number } } })
        .__nativeWindow;
      return win?.getWindowSize?.() ?? null;
    };
    this.context.onExtentAdopted = (w, h) => {
      // The swapchain was wedged on a stale requested size and self-healed
      // to the real window extent — adopt it into the JS-side dims too so
      // canvas.width/viewports agree, and re-fire "resize" so the renderer's
      // watcher converges (its live DPR read maps canvas.width back to the
      // physical extent).
      this._physWidth = w;
      this._physHeight = h;
      this._cssWidth = w / this.cssScale;
      this._cssHeight = h / this.cssScale;
      this.setSize(w, h);
      this.dispatchEvent({ type: "resize", width: w, height: h });
    };
    this.context.onSwapchainDead = () => {
      // Same escalation the Android resume path uses: drop the dead
      // VkSurface and create a fresh one on the same window. rebindSurface
      // zeroes the configured dims so the next acquire reconfigures; the
      // "resize" re-fire wakes damage-gated renderers so the healed frame
      // actually repaints.
      const g = globalThis as {
        __nativeWindow?: { recreateGpuSurface?: (instancePtr: unknown) => void };
        __wgpuInstancePtr?: unknown;
      };
      if (g.__nativeWindow?.recreateGpuSurface && g.__wgpuInstancePtr !== undefined) {
        g.__nativeWindow.recreateGpuSurface(g.__wgpuInstancePtr);
        this.dispatchEvent({ type: "resize", width: this._width, height: this._height });
      }
    };
    this.context["resize"](width, height);
  }

  get width(): number { return this._width; }
  get height(): number { return this._height; }
  // HTMLCanvasElement semantics: assigning width/height resizes the backing
  // store. Without these setters `canvas.width = w` (AppRenderer.onResize)
  // silently no-ops and the UI/render layout stays at the stale size while
  // the swapchain tracks the real window size — the frame ends up uniformly
  // stretched, which reads as blurry text and edges.
  set width(w: number) { this.setSize(w, this._height); }
  set height(h: number) { this.setSize(this._width, h); }
  // HTMLCanvasElement semantics: width/height are backing-buffer px while
  // clientWidth/Height are CSS layout px (= physical extent / scaleFactor).
  private scaleFactor?: () => number;
  private get cssScale(): number {
    const dpr = this.scaleFactor?.()
      ?? (globalThis as { window?: { devicePixelRatio?: number } })
        .window?.devicePixelRatio;
    return typeof dpr === "number" && dpr > 0 ? dpr : 1;
  }
  get clientWidth(): number { return this._cssWidth; }
  get clientHeight(): number { return this._cssHeight; }

  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    return { left: 0, top: 0, right: this._width, bottom: this._height, width: this._width, height: this._height };
  }

  get pointerLocked(): boolean { return this._pointerLocked; }

  /** Apply a CSS cursor name to the owning native window. Renderer modules
   *  use this for embedded web/OSR views whose cursor styles are reported
   *  out-of-band rather than through DOM style. */
  setCursor(cursor: string): boolean {
    const win = (globalThis as { __nativeWindow?: { setCursor?: (cursor: string) => boolean } })
      .__nativeWindow;
    return win?.setCursor?.(cursor) === true;
  }

  requestPointerLock(): Promise<void> | void {
    this._pointerLocked = true;
    // Grab mouse + keyboard via the native window. The OS grab only applies once the
    // window is focused AND the player has produced a real input gesture
    // (click/keypress/touch) — a request made earlier (e.g. at boot) stays
    // pending and captures on the first click; it can never seize the
    // cursor on its own. See NativeWindow.grabInput.
    const win = (globalThis as any).__nativeWindow;
    if (win?.grabInput) win.grabInput(true);
    this.dispatchEvent({ type: "pointerlockchange" });
  }

  exitPointerLock(): void {
    this._pointerLocked = false;
    // Release grab
    const win = (globalThis as any).__nativeWindow;
    if (win?.grabInput) win.grabInput(false);
    this.dispatchEvent({ type: "pointerlockchange" });
  }

  // The engine's SurfaceManager calls canvas.getContext("webgpu")
  getContext(contextId: string): NativeCanvasContext | null {
    if (contextId === "webgpu") return this.context;
    return null;
  }

  /** Apply a real window-extent change (physical px). Returns true when the
   *  backing or CSS-px size actually changed (i.e. a "resize" event was
   *  dispatched) — callers can skip downstream notifications on no-ops. */
  resize(width: number, height: number): boolean {
    this._physWidth = width;
    this._physHeight = height;
    const oldCssW = this._cssWidth;
    const oldCssH = this._cssHeight;
    this._cssWidth = width / this.cssScale;
    this._cssHeight = height / this.cssScale;
    const cssChanged = this._cssWidth !== oldCssW || this._cssHeight !== oldCssH;
    const sizeChanged = this.setSize(width, height);
    // Fire "resize" on a CSS-px change too — a scale-factor change at a
    // fixed physical extent is still a resize in browser semantics (and it
    // re-fires CanvasResizeWatcher, which re-reads the live DPR).
    if (!sizeChanged && !cssChanged) return false;
    this.dispatchEvent({ type: "resize", width, height });
    return true;
  }

  /** Update backing dims + reconfigure the wgpu surface (no event).
   *  Returns false when the dims didn't change (callers skip the event). */
  private setSize(width: number, height: number): boolean {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    if (width === this._width && height === this._height) return false;
    this._width = width;
    this._height = height;
    this.context?.resize(width, height);
    return true;
  }

  getSurfacePtr(): ptr { return this.surfacePtr; }

  /** Map a physical-window-px pointer coordinate into this canvas's
   *  coordinate space (backing-buffer px). */
  toBufferX(x: number): number { return x * (this._width / Math.max(1, this._physWidth)); }
  toBufferY(y: number): number { return y * (this._height / Math.max(1, this._physHeight)); }

  /** Swap the native surface backing this canvas — Android resume recreates
   *  the wgpu surface after suspend destroyed it. The renderer-visible canvas
   *  identity stays the same (listeners, getContext handle). */
  rebindSurface(surfacePtr: ptr): void {
    this.surfacePtr = surfacePtr;
    this.context?.rebindSurface(surfacePtr);
  }

  // ── Pixel readback (canvas.toBlob / drawImage sources) ──
  //
  // Reading the swapchain texture is only valid inside a frame, before
  // present(). The host injects `readbackHook` (the GPU copy machinery);
  // `captureNextFrame()` defers the copy into the next pre-present hook and
  // caches the result. `getPixelData()`/`drawImage` consumers get the cache;
  // async consumers (toBlob, captureFrame) await the next frame.
  private readbackHook: (() => Uint8Array | null) | null = null;
  private lastPixels: Uint8Array | null = null;
  private captureInFlight: Promise<Uint8Array | null> | null = null;

  /** Called by createNativeHost after the device + context are configured. */
  setReadbackHook(hook: () => Uint8Array | null): void {
    this.readbackHook = hook;
  }

  /**
   * Capture the next presented frame as tightly-packed RGBA8. The copy runs
   * inside the context's pre-present hook — the only point where the surface
   * texture is valid. Resolves with the last captured frame on timeout
   * (paused render loop) or null if no capture has ever succeeded.
   */
  captureNextFrame(timeoutMs = 3000): Promise<Uint8Array | null> {
    if (this.captureInFlight) return this.captureInFlight;
    const hook = this.readbackHook;
    if (!hook) return Promise.resolve(this.lastPixels);
    this.captureInFlight = new Promise<Uint8Array | null>((resolve) => {
      const ctx = this.context;
      if (!ctx) { this.captureInFlight = null; resolve(this.lastPixels); return; }
      let done = false;
      const finish = (v: Uint8Array | null) => {
        if (done) return;
        done = true;
        this.captureInFlight = null;
        resolve(v);
      };
      const unsub = ctx.onBeforePresent(() => {
        unsub();
        let pixels: Uint8Array | null = null;
        try { pixels = hook(); } catch { /* readback failed */ }
        if (pixels) this.lastPixels = pixels;
        finish(pixels ?? this.lastPixels);
      });
      setTimeout(() => { unsub(); finish(this.lastPixels); }, timeoutMs).unref?.();
    });
    return this.captureInFlight;
  }

  /** Pixels of the most recent captured frame (drawImage-compatible), or null
   *  before the first async capture completes. */
  getPixelData(): Uint8Array | null {
    return this.lastPixels;
  }

  toBlob(callback: (blob: Blob | null) => void, _type?: string, _quality?: number): void {
    void this.captureNextFrame().then((pixels) => {
      if (!pixels) { callback(null); return; }
      callback(new Blob([new Uint8Array(encodePNG(this._width, this._height, pixels))], { type: "image/png" }));
    });
  }

  toDataURL(_type?: string, _quality?: number): string {
    const pixels = this.lastPixels;
    if (!pixels) return "data:,";
    const png = encodePNG(this._width, this._height, pixels);
    return `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
  }
}
