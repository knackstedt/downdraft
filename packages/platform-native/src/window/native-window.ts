// ============================================================================
// native-window.ts — native window + wgpu surface + event loop + rAF + input
//
// This is the main native window manager. It:
//   1. Creates a native window
//   2. Creates a wgpu surface from the window's native handle
//   3. Creates a NativeSurface (HTMLCanvasElement-compatible)
//   4. Runs the event loop (poll native events, dispatch rAF callbacks)
//   5. Translates native events to DOM-compatible events
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { MiniEventTarget } from "../dom/mini-event-target";
import type { ptr } from "../ffi/ffi-adapter";
import { wgpu } from "../gpu/wgpu-ffi";
import { fireGlobalHotkey } from "./global-hotkeys";
import { pullDropPayload, type DropPathPull } from "./drop-payload";
import { pullTextPayload, type TextPayloadPull } from "./text-payload";
import { NativeSurface } from "./native-surface";
import {
    DD_EVENT_CLOSE_REQUEST,
    DD_EVENT_DIALOG_RESULT,
    DD_EVENT_DROP_FILE,
    DD_EVENT_FOCUS_GAINED,
    DD_EVENT_FOCUS_LOST,
    DD_EVENT_HOTKEY,
    DD_EVENT_IME_PREEDIT,
    DD_EVENT_KEY_DOWN,
    DD_EVENT_KEY_UP,
    DD_EVENT_MENU_ACTION,
    DD_EVENT_MOUSE_DOWN,
    DD_EVENT_MOUSE_MOVE,
    DD_EVENT_MOUSE_UP,
    DD_EVENT_MOVED,
    DD_EVENT_NONE,
    DD_EVENT_OCCLUDED,
    DD_EVENT_QUIT,
    DD_EVENT_RESIZE,
    DD_EVENT_RESUMED,
    DD_EVENT_SCALE_CHANGED,
    DD_EVENT_SUSPENDED,
    DD_EVENT_TEXT_INPUT,
    DD_EVENT_THEME_CHANGED,
    DD_EVENT_TOUCH,
    DD_EVENT_TRAY_EVENT,
    DD_EVENT_VSYNC,
    DD_EVENT_WHEEL,
    DD_EVENT_WINDOW_CLOSE,
    DD_WIN_ALWAYS_ON_TOP,
    DD_WIN_CLICK_THROUGH,
    DD_WIN_DECORATIONS,
    DD_WIN_HIDDEN,
    DD_WIN_RESIZABLE,
    DD_WIN_SKIP_TASKBAR,
    DD_WIN_TRANSPARENT,
    KMOD_ALT,
    KMOD_CTRL,
    KMOD_GUI,
    KMOD_SHIFT,
    win,
    winDesktop,
    winCursor,
    winClipboardExt,
    winDisplayExt,
    winDrop,
    winText,
    winExt,
    winMulti,
    wireButtonsToDom
} from "./window-ffi";

// Lazily bound — wgpu-device.ts pulls the whole JS shim graph (encoder,
// resources, limits…), which under the dev shell's ModuleRunner is seconds
// of transform. The window must not import it statically: the slim early
// host maps the window while that graph is still transforming. The first
// loop iterations just skip the poll until the binding resolves.
let pollLiveDevicesLost: (() => void) | null = null;
let pollLiveDevicesLostLoading = false;
function ensureDeviceLostPoll(): void {
  if (pollLiveDevicesLost || pollLiveDevicesLostLoading) return;
  pollLiveDevicesLostLoading = true;
  void import("../gpu/wgpu-device")
    .then((m) => { pollLiveDevicesLost = m.pollLiveDevicesLost; })
    .catch(() => { /* poll is best-effort */ });
}

const log = createLogger("info");

// Embedded-node-mobile builds report process.platform === "android". On
// Android the window is created by the app thread's winit loop — async from
// this thread's perspective — and can be destroyed/recreated by the OS at
// suspend/resume boundaries.
const IS_ANDROID = process.platform === "android";

// Touch events synthesize pointer events with ids in a dedicated range so
// they can never collide with the synthetic mouse pointerId (1).
const TOUCH_POINTER_BASE = 1000;

export interface NativeWindowConfig {
  title: string;
  width: number;
  height: number;
  resizable?: boolean;
  /** Request window activation on creation. Default false — the window maps
   *  inactive so launching an app never steals focus (e.g. dev-shell
   *  restarts while the user is typing elsewhere). WMs may still focus the
   *  window per their own policy; this only controls whether WE ask. */
  focused?: boolean;
  /** Desktop-entry identity (Linux): applied as the Wayland app_id and both
   *  X11 WM_CLASS parts so the WM matches the window to <appId>.desktop's
   *  icon. Pass the packaged app's desktop id, e.g. "com.example.app".
   *  No-op on other platforms and on libs predating the symbol. */
  appId?: string;
  /** Path to an image decoded as the window icon (_NET_WM_ICON on X11,
   *  taskbar icon on Windows, xdg-toplevel-icon-v1 on supporting Wayland
   *  compositors; other Wayland compositors resolve icons via appId). */
  iconPath?: string;
  /** Secondary window (overlay/splitscreen) — created through
   *  dd_window_secondary_create against a live primary window instead of the
   *  singleton create path. */
  secondary?: boolean;
  /** WM placement when x/y are omitted. Applies to primary windows too via
   *  dd_window_set_create_options when the platform lib exports it. */
  x?: number;
  y?: number;
  decorations?: boolean;
  transparent?: boolean;
  alwaysOnTop?: boolean;
  /** X11: _NET_WM_WINDOW_TYPE_UTILITY; Windows: WS_EX_TOOLWINDOW. */
  skipTaskbar?: boolean;
  /** Map with cursor hit-testing off (overlay default; secondary only). */
  clickThrough?: boolean;
  /** Create invisible — caller shows after the first frame is presented. */
  hidden?: boolean;
  /** Min/max inner size in physical px (primary windows via
   *  dd_window_set_create_options; secondaries ignore these — call
   *  setMinSize/setMaxSize post-create instead). */
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export function isHeadlessWindowRequested(): boolean {
  return process.env.DOWNDRAFT_HEADLESS === "1" && process.env.DOWNDRAFT_HEADED !== "1";
}

type RAFCallback = (time: number) => void;

// setImmediate is Node/Bun-only — Deno and browser-likes use setTimeout(0).
// Under the dev shell the session tracker wraps the global timers and
// cancels session-owned handles on restart; the run loop is host-internal
// and must keep scheduling across session restarts, so it goes through the
// tracker's untracked channel whenever a tracker is installed.
const scheduleImmediate: (fn: () => void) => void = (fn) => {
  const tracker = (globalThis as any).__ddSession;
  if (typeof tracker?.untrackedImmediate === "function") {
    tracker.untrackedImmediate(fn);
    return;
  }
  if (typeof setImmediate === "function") setImmediate(fn);
  else setTimeout(fn, 0);
};

// DOM wheel events report ±100px of deltaY per detent in pixel mode;
// The wire format reports raw detents, so scale to match what DOM consumers expect.
const WHEEL_PIXELS_PER_DETENT = 100;

// rAF dispatches may fire up to this much early — absorbs sub-ms timing noise
// so a frame whose acquire blocked ~one vsync isn't double-parked by the
// pacing check.
const RAF_DISPATCH_EPSILON_MS = 0.5;

// Window-event read buffer — shared across NativeWindow instances: events are
// consumed synchronously on this thread, and an event popped by one
// window's loop is forwarded to the owning window's handler with these
// views still hot (a routed Text payload lives in the buffer, not in the
// per-event int slots). i32 slot 15 carries the owning window handle.
const sharedEventData = new ArrayBuffer(64);
const sharedEventView = new Int32Array(sharedEventData);
const sharedEventFloatView = new Float32Array(sharedEventData);

export class NativeWindow extends MiniEventTarget {
  /** Shim window handle — 0 for the primary (the whole legacy surface is
   *  the h=0 case), 1+ for secondary windows from dd_window_secondary_create.
   *  Every queued event carries its owning handle in i32 slot 15. */
  readonly windowHandle: number = 0;
  /** Live windows by shim handle — routes shared-queue events to the right
   *  instance (any window's loop pops any event, then forwards). */
  private static byHandle = new Map<number, NativeWindow>();

  /** Look up a live window by shim handle (0 = primary). */
  static forHandle(handle: number): NativeWindow | undefined {
    return NativeWindow.byHandle.get(handle);
  }

  /** Every live window — primary (handle 0) first if present. */
  static allWindows(): NativeWindow[] {
    return [...NativeWindow.byHandle.values()];
  }
  /** Default action for an unvetoed "closerequest" — the close-policy half
   *  of quitOnLastWindow. "lastWindow": proceed (primary quits, secondary
   *  destroys). "explicit": hide the window instead — the process stays
   *  alive until the app quits explicitly (tray/background apps). Any
   *  synchronous closerequest listener can still veto either way. */
  closePolicy: "lastWindow" | "explicit" = "lastWindow";
  private surface: NativeSurface | null = null;
  // rAF handles: unique IDs → callbacks. The previous implementation used a
  // Set and returned Set.size as the "id", so ids collided and
  // cancelAnimationFrame was a documented no-op.
  private rafCallbacks: Map<number, RAFCallback> = new Map();
  private nextRafId = 1;
  private running: boolean = false;
  private startTime: number = 0;
  private surfacePtr: ptr = 0;
  // rAF dispatch pacing. Browsers fire rAF at most once per vsync; the native
  // pump otherwise runs at event-loop speed whenever no callback blocks
  // inside getCurrentTexture() — e.g. dirty-tracked frames that skip draws,
  // one-shot renderers, or an acquired-but-unwritten texture left cached.
  // The render loop then free-runs (~1100 "fps" on a 360Hz panel) and burns
  // a core. lastRafDispatch timestamps the previous dispatch; frameIntervalMs
  // is derived from the display's refresh rate (re-queried on window moves).
  private lastRafDispatch = -1e9;
  private frameIntervalMs = 0;
  // Quiet-iteration streak for idle backoff — consecutive runLoop passes
  // with no events, no rAF dispatch, and no armed callbacks deepen the
  // wait_event timeout (4 → 8 → 16ms). Any work resets it to 0.
  private idleLoopStreak = 0;
  // Pump-loop observability — always-on counters (a few int bumps per
  // iteration, noise next to the FFI call); the 5s stats line is gated on
  // DOWNDRAFT_PUMP_STATS and is emitted through the standard logger. The
  // native side reports its own queue-residency counters via pumpStatsBuf.
  private pumpStats = { iters: 0, waits: 0, emptyWaits: 0, events: 0, dispatches: 0 };
  private pumpStatsBuf = new BigInt64Array(4);
  private pumpStatsPrev = new BigInt64Array(4);
  private pumpStatsAt = 0;
  private static readonly PUMP_STATS = (() => {
    try {
      return (globalThis as { process?: { env?: Record<string, string> } }).process?.env
        ?.DOWNDRAFT_PUMP_STATS === "1";
    } catch {
      return false;
    }
  })();
  // The cached interval is re-validated on this cadence: a MOVED-driven
  // re-query can latch mid-drag while winit still reports the window on its
  // previous monitor, and a periodic check bounds that staleness (and any
  // missed move event) to ~one poll instead of persisting for the session.
  private frameIntervalCheckedAt = -1e9;
  /** Candidate interval awaiting confirmation (see frameInterval flap guard). */
  private pendingFrameInterval = 0;
  private static readonly FRAME_INTERVAL_RECHECK_MS = 2000;
  // Vsync pacing (Android): the platform's Choreographer thread emits
  // DD_EVENT_VSYNC per display refresh once armed via set_vsync_wanted.
  // When those ticks arrive, rAF dispatch keys off them — phase-aligned to
  // the compositor — instead of the software frameInterval() clock, and the
  // observed tick interval feeds back as the true refresh rate (winit can't
  // report it on Android). vsyncTick is consumed by runLoop each iteration;
  // lastVsyncAt (performance.now) detects a stalled tick stream and falls
  // back to the timer so a dead Choreographer can never freeze the app.
  private vsyncDriven = false;
  private vsyncTick = false;
  private vsyncIntervalMs = 0;
  private lastVsyncMicros = 0;
  private lastVsyncAt = -1e9;
  private vsyncWanted = false;
  private pressedKeys = new Set<number>();
  // Window-event reads go through the module-shared buffer above — per-window
  // buffers would strand forwarded events (the payload stays in the
  // popping window's buffer).
  // Latest window resize, coalesced — the native pump emits one event per pixel during a
  // drag (and a burst on maximize); only the newest dims are applied, once
  // per loop iteration, so listeners + the surface see a single resize.
  private pendingResize: { width: number; height: number; source: "event" | "reconcile" } | null = null;

  /** Queue a resize, preserving event-derived data over a same-iteration
   *  reconcile snapshot. Reconcile is ground truth on its own iteration, but
   *  it must not clobber a newer native resize that is already queued. */
  private queuePendingResize(width: number, height: number, source: "event" | "reconcile"): void {
    if (!(width > 0) || !(height > 0)) return;
    if (source === "reconcile" && this.pendingResize?.source === "event") return;
    this.pendingResize = { width, height, source };
  }
  // Extent-reconcile cadence (see the runLoop check) — resizes can be missed
  // entirely when the platform moves/resizes the window outside winit's
  // event stream (monitor disconnect re-homing, WM re-tiles on output
  // teardown), so the cached surface extent is truth-checked on this period.
  private static readonly EXTENT_RECHECK_MS = 2000;
  private lastExtentCheck = 0;
  // Click synthesis — The wire format reports raw button transitions only; DOM click /
  // dblclick (which apps gate pointer lock and UI activation on) are
  // derived here: a mouseup matching the last mousedown's button fires click.
  private lastMouseDown: { button: number } | null = null;
  private lastClickAt = -1e9;
  private lastClickButton = -1;
  private lastClickX = -1;
  private lastClickY = -1;
  private clickCount = 0;
  // Focus-click suppression: on X11 a click that raises/focuses an unfocused
  // window is still delivered to it as a normal press+release, so the
  // synthesized "click" would fire pointer-lock / UI-activation handlers for
  // what the user meant as pure window activation (e.g. launching the app
  // and clicking the new window to focus it locks the pointer instantly).
  // Any click completing within this window of a Focused(true) is treated as
  // the focus click and its click/dblclick synthesis is skipped — the press
  // and release events themselves still flow through.
  private focusGainedAt = -1e9;
  private static readonly FOCUS_CLICK_SUPPRESS_MS = 250;
  // Focus + input-grab tracking. Grabbing the cursor while unfocused traps
  // the pointer on a window the user can't see (the X11 grab survives the
  // focus switch), so a grab applies only while focused — AND only after a
  // real input gesture in the current focus period. A requestPointerLock()
  // at boot (or before focus) goes pending and captures the cursor on the
  // player's first click/keypress, never before — an app can never seize
  // the pointer on its own. Focus loss releases the grab entirely and
  // clears the request (apps must re-request, matching pointer-lock
  // semantics).
  private focused = false;
  private inputGrabWanted = false;
  private gestureSeen = false;
  // Opt-in activation retry — winit's focus_window() silently no-ops until
  // the WM reports the window visible (a state that settles some event
  // iterations after create), so a config.focused request retries in the run
  // loop until focus lands or the budget runs out (~50ms apart, ~3s total).
  // WMs may still refuse activation — that's their call.
  private focusRequestAttempts = 0;
  private lastFocusAttempt = -1e9;
  // Boot splash (SplashScreen) — covers the window with a procedural spinner
  // from host creation until the app's render loop registers its first rAF
  // callback (detected in requestAnimationFrame below).
  private splash: { tick: RAFCallback; stop(): void } | null = null;
  // Terminal state: QUIT dispatched "close" (closeDispatched) and the OS
  // window was dropped (destroyed). Read via the `closed` getter — a close
  // that lands before the entry registers its "close" listener must still
  // resolve the entry's close-await instead of hanging it.
  private closeDispatched = false;
  private destroyed = false;

  // Touch: id of the pointer currently treated as primary (first active
  // contact) — DOM compat mouse events are synthesized only for it.
  private primaryTouchId: number | null = null;
  // Last raw position per active touch id — movementX/Y on synthesized
  // pointer/mouse events (deltas feed pointer-locked camera look; absent
  // values are read as undefined → NaN by app handlers).
  private lastTouchPos = new Map<number, [number, number]>();
  // Long-press context-click synthesis for the primary touch. Mobile UIs do
  // not have a right button; without this translation NativeActivity apps can
  // never reach either DOM contextmenu handlers or the right-button paths of
  // custom GPU surfaces.
  private touchLongPress: {
    id: number;
    x: number;
    y: number;
    fired: boolean;
  } | null = null;
  private touchLongPressTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly TOUCH_LONG_PRESS_MS = 550;
  // clientX/Y are buffer px here. 28px is ~14dp at density 2 — close to
  // Android's long-press touch slop without canceling on ordinary finger noise.
  private static readonly TOUCH_LONG_PRESS_SLOP_PX = 28;
  // Set on DD_EVENT_SUSPENDED, cleared on RESUMED — gates the resume path's
  // surface recreation.
  private surfaceSuspended = false;

  constructor(config: NativeWindowConfig) {
    super();
    // Width/height are public config input: NaN, zero, negatives, and huge
    // values otherwise reach native creation, where clamping silently turns
    // them into 1px or WM-specific geometry. Normalize to a sane positive
    // integer before any create/early-host path consumes them.
    config = {
      ...config,
      width: Number.isFinite(config.width) ? Math.max(1, Math.min(16384, Math.round(config.width))) : 1280,
      height: Number.isFinite(config.height) ? Math.max(1, Math.min(16384, Math.round(config.height))) : 720,
    };
    // 1. Create the native window — identity/icon must land before create (the
    // winit attrs bake them in); env-based DD_APP_ID/DD_APP_ICON covers
    // launcher-exported env, these cover runtimes whose process.env writes
    // never reach the dlopen'd lib's environ (Bun).
    if (config.appId || config.iconPath) {
      try {
        if (config.appId) winExt.dd_window_set_app_name?.(config.appId, config.appId);
        if (config.iconPath) winExt.dd_window_set_icon_file?.(config.iconPath);
      } catch { /* older lib without the symbols — identity just doesn't apply */ }
    }
    if (config.secondary) {
      const create = winMulti.dd_window_secondary_create;
      if (!create) {
        throw new Error("Secondary windows require a platform lib with dd_window_secondary_create");
      }
      const flags =
        (config.resizable !== false ? DD_WIN_RESIZABLE : 0)
        | (config.decorations !== false ? DD_WIN_DECORATIONS : 0)
        | (config.transparent ? DD_WIN_TRANSPARENT : 0)
        | (config.alwaysOnTop ? DD_WIN_ALWAYS_ON_TOP : 0)
        | (config.skipTaskbar ? DD_WIN_SKIP_TASKBAR : 0)
        | (config.clickThrough ? DD_WIN_CLICK_THROUGH : 0)
        | (config.hidden ? DD_WIN_HIDDEN : 0);
      const handle = create(
        config.title,
        config.x ?? -2147483648,
        config.y ?? -2147483648,
        config.width,
        config.height,
        flags,
      );
      if (handle <= 0) {
        throw new Error(`Failed to create secondary window (error ${handle})`);
      }
      (this as { windowHandle: number }).windowHandle = handle;
      NativeWindow.byHandle.set(handle, this);
    } else {
      // Pre-create options — the primary window's create flags used to be
      // hardcoded (resizable+decorated+visible, WM-placed). The flags below
      // are authoritative when the lib exports the symbol; the defaults
      // reproduce the legacy behavior exactly.
      try {
        winDesktop.dd_window_set_create_options?.(
          (config.resizable !== false ? DD_WIN_RESIZABLE : 0)
            | (config.decorations !== false ? DD_WIN_DECORATIONS : 0)
            | (config.transparent ? DD_WIN_TRANSPARENT : 0)
            | (config.alwaysOnTop ? DD_WIN_ALWAYS_ON_TOP : 0)
            | (config.skipTaskbar ? DD_WIN_SKIP_TASKBAR : 0)
            | (config.hidden ? DD_WIN_HIDDEN : 0),
          config.x ?? -2147483648,
          config.y ?? -2147483648,
          config.minWidth ?? 0,
          config.minHeight ?? 0,
          config.maxWidth ?? 0,
          config.maxHeight ?? 0,
        );
      } catch { /* older lib — create proceeds with legacy defaults */ }
      const result = win.dd_window_create(config.title, config.width, config.height);
      if (result !== 0) {
        throw new Error(`Failed to create native window (error ${result})`);
      }
      NativeWindow.byHandle.set(0, this);
    }
    // Windows map inactive — activation is opt-in (see NativeWindowConfig);
    // the retry loop in runLoop issues the actual request.
    if (config.focused) this.focusRequestAttempts = 60;

    // Android: create_window only *records* the request — the app thread's
    // winit loop creates the Window when resumed() lands (which may have
    // happened before we even started). Block here until the RESUMED wire
    // event arrives, then the real surface exists for step 2.
    if (IS_ANDROID) {
      this.waitForAndroidResume();
      // The requested dims are advisory — adopt the actual window size.
      const sz = this.getWindowSize();
      if (sz.width > 0 && sz.height > 0) {
        config.width = sz.width;
        config.height = sz.height;
      }
    }

    // 2. Create wgpu surface from the window.
    // The instance ptr is published by installGPU() on the global object.
    const instance = (globalThis as any).__wgpuInstancePtr ?? 0;
    this.surfacePtr = win.dd_window_create_wgpu_surface(instance, this.windowHandle) as unknown as number;
    if (!this.surfacePtr) {
      throw new Error("Failed to create wgpu surface from the native window");
    }

    // 3. Create NativeSurface — the scale-factor getter feeds its CSS-px
    //    clientWidth/clientHeight (the window polyfill doesn't exist yet).
    //    Seed from the real post-create extent, not the requested logical
    //    dimensions: KWin placement/scaling/restored state may already have
    //    changed them, and a stale first swapchain causes the launch-time
    //    resize/reconfigure churn seen on Plasma.
    let surfaceWidth = config.width;
    let surfaceHeight = config.height;
    try {
      const actual = this.getWindowSize();
      if (actual.width > 0 && actual.height > 0) {
        surfaceWidth = actual.width;
        surfaceHeight = actual.height;
      }
    } catch { /* pre-size libs — requested dims are the only fallback */ }
    this.surface = new NativeSurface(
      surfaceWidth, surfaceHeight, this.surfacePtr,
      () => this.getDisplayInfo().scaleFactor,
    );
    this.startTime = performance.now();
  }

  /**
   * Move the wgpu surface onto a different instance. wgpu surfaces are
   * instance-scoped — when the GPU fallback path acquires its device on a
   * secondary-backend instance (the GL tier), the surface made at window
   * creation is incompatible and must be recreated. rebindSurface zeroes
   * the configured dims so the next acquire lazily reconfigures.
   */
  recreateGpuSurface(instancePtr: ptr): void {
    if (this.surfacePtr) {
      try { wgpu.wgpu_shim_surface_unconfigure(this.surfacePtr); } catch { /* best-effort */ }
      try { wgpu.wgpu_shim_release_surface(this.surfacePtr); } catch { /* best-effort */ }
      this.surfacePtr = 0;
    }
    this.surfacePtr = win.dd_window_create_wgpu_surface(instancePtr, this.windowHandle) as unknown as number;
    if (!this.surfacePtr) {
      throw new Error("Failed to recreate wgpu surface on the fallback instance");
    }
    this.surface?.rebindSurface(this.surfacePtr);
  }

  /**
   * Block until the Android winit loop reports RESUMED (window created).
   * Non-RESUMED events can only be pre-window noise — dropped. Unbounded:
   * a launch behind the keyguard produces a ~ms-long resume→suspend cycle
   * and the activity only gains a real window on the NEXT resume (unlock),
   * which can take arbitrarily long — the recorded create request is
   * persistent, so winit fulfils it whenever that resume lands. Dying here
   * (as a hard timeout did) leaves the process unrecoverable behind the
   * lockscreen. A true wedge (dead loop thread) is still diagnosable via
   * the periodic log.
   */
  private waitForAndroidResume(): void {
    let waited = 0;
    for (;;) {
      const t = win.dd_window_wait_event(sharedEventData as any, 500);
      if (t === DD_EVENT_RESUMED) {
        this.surfaceSuspended = false;
        return;
      }
      waited += 500;
      if (waited % 30_000 === 0) {
        log.info(
          "NativeWindow",
          `still waiting for Android resume after ${waited / 1000}s — activity not resumed (device locked or app backgrounded?)`,
        );
      }
    }
  }

  getSurface(): NativeSurface {
    if (!this.surface) throw new Error("Window not initialized");
    return this.surface;
  }

  // ── requestAnimationFrame ──

  /** Attach the boot splash. It runs until the first rAF callback that is
   *  not its own tick registers — i.e. the app's render loop starting. */
  attachSplash(splash: { tick: RAFCallback; start(): void; stop(): void }): void {
    this.splash?.stop();
    this.splash = splash;
    splash.start();
  }

  /** Stop a running boot splash (e.g. an adopted early host whose caller
   *  disabled it). */
  stopSplash(): void {
    this.splash?.stop();
    this.splash = null;
  }

  /** True once the window has dispatched "close" or been destroyed — used
   *  by entries whose close-await may install after the event fired. */
  get closed(): boolean {
    return this.closeDispatched || this.destroyed;
  }

  /** Retitle the OS window (adopted-host config reconciliation). */
  setTitle(title: string): void {
    const f = winMulti.dd_window_secondary_set_title;
    if (f) { try { f(this.windowHandle, title); return; } catch { /* fall through */ } }
    if (this.windowHandle === 0) {
      try { win.dd_window_set_title(title); } catch { /* older lib */ }
    }
  }

  /** Decode + apply a window icon after creation. Primarily for adopted
   *  early-boot windows whose real entry config arrives after the native
   *  window already exists. Returns false when the lib/decode rejects it. */
  setIcon(path: string): boolean {
    try { return winExt.dd_window_set_icon_file?.(path) === 0; }
    catch { return false; }
  }

  /** Arm the activation-retry loop as if config.focused had been passed —
   *  used when an adopted host was created before the caller's window
   *  config was known. */
  requestFocus(): void {
    if (!this.focused) this.focusRequestAttempts = 60;
  }

  requestAnimationFrame(callback: RAFCallback): number {
    if (this.splash && callback !== this.splash.tick) {
      this.splash.stop();
      this.splash = null;
    }
    if (this.rafCallbacks.size === 0) this.setVsyncWanted(true);
    const id = this.nextRafId++;
    this.rafCallbacks.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.rafCallbacks.delete(id);
  }



  // ── Event loop ──

  start(): void {
    if (this.running || this.destroyed) return;
    this.running = true;
    this.runLoop();
  }

  stop(): void {
    this.running = false;
  }

  grabInput(grab: boolean): void {
    this.inputGrabWanted = grab;
    // The OS grab applies only while focused AND after a real input gesture
    // (pointerdown/keydown/touchstart) in the current focus period — a
    // requestPointerLock() at boot can't capture the cursor before the
    // player has clicked the window. Release is unconditional.
    const want = grab && this.focused && this.gestureSeen ? 1 : 0;
    const f = winMulti.dd_window_secondary_grab;
    if (f) { f(this.windowHandle, want); return; }
    if (this.windowHandle === 0) win.dd_window_grab_input(want);
  }

  /** Apply a pending grab request once focus + a gesture allow it. Called
   *  from FOCUS_GAINED and from input-event handlers (after gestureSeen is
   *  marked, so a requestPointerLock() inside a click listener applies
   *  immediately). */
  private applyPendingGrab(): void {
    if (this.inputGrabWanted && this.focused && this.gestureSeen) {
      const f = winMulti.dd_window_secondary_grab;
      if (f) f(this.windowHandle, 1);
      else if (this.windowHandle === 0) win.dd_window_grab_input(1);
    }
  }

  /** Refcounted arm count — the native text-input latch is window-global
   *  while consumers (editor surfaces, html-ui docs) arm/disarm it
   *  independently. Pairing start/stop per caller keeps one consumer's
   *  disarm from killing another's arm. */
  private textInputArms = 0;

  /** Arm native text input (IME + textinput events). Refcounted — pair
   *  with stopTextInput; the latch drops when the last armer releases. */
  startTextInput(): void {
    this.textInputArms++;
    if (this.textInputArms === 1) win.dd_window_start_text_input();
  }

  /** Disarm native text input — releases this caller's arm. */
  stopTextInput(): void {
    if (this.textInputArms === 0) return;
    if (--this.textInputArms === 0) win.dd_window_stop_text_input();
  }

  /** Re-request the soft keyboard without taking another refcounted arm.
   *  Android lets the user dismiss the IME independently of the logical
   *  text-input arm; editable surfaces call this on a repeat tap inside an
   *  active edit session so the keyboard can be raised again. */
  requestTextInput(): void {
    win.dd_window_start_text_input();
  }

  /** Set the text input rect (for IME candidate window positioning). */
  setTextInputRect(x: number, y: number, w: number, h: number): void {
    win.dd_window_set_text_input_rect(x, y, w, h);
  }

  /** Toggle borderless-desktop fullscreen. */
  setFullscreen(enabled: boolean): void {
    const f = winMulti.dd_window_secondary_set_fullscreen;
    if (f) { f(this.windowHandle, enabled ? 1 : 0); return; }
    if (this.windowHandle === 0) win.dd_window_set_fullscreen(enabled ? 1 : 0);
  }

  /** Window position in screen coordinates. */
  getWindowPos(): { x: number; y: number } {
    const out = new Int32Array(2);
    const f = winMulti.dd_window_secondary_get_pos;
    if (f) f(this.windowHandle, out.subarray(0, 1) as any, out.subarray(1, 2) as any);
    else if (this.windowHandle === 0)
      win.dd_window_get_pos(out.subarray(0, 1) as any, out.subarray(1, 2) as any);
    return { x: out[0]!, y: out[1]! };
  }

  setWindowPos(x: number, y: number): void {
    const f = winMulti.dd_window_secondary_set_pos;
    if (f) { f(this.windowHandle, x, y); return; }
    if (this.windowHandle === 0) win.dd_window_set_pos(x, y);
  }

  /** Frame border sizes ({top,left,bottom,right}); null when the WM hasn't
   *  framed the window yet or doesn't report extents (Wayland). */
  getWindowBorders(): { top: number; left: number; bottom: number; right: number } | null {
    const out = new Int32Array(4);
    const rc = win.dd_window_get_borders(
      out.subarray(0, 1) as any, out.subarray(1, 2) as any,
      out.subarray(2, 3) as any, out.subarray(3, 4) as any);
    if (rc !== 0) return null;
    return { top: out[0]!, left: out[1]!, bottom: out[2]!, right: out[3]! };
  }

  /** Window size in pixels. */
  getWindowSize(): { width: number; height: number } {
    const out = new Int32Array(2);
    const f = winMulti.dd_window_secondary_get_size;
    if (f) f(this.windowHandle, out.subarray(0, 1) as any, out.subarray(1, 2) as any);
    else if (this.windowHandle === 0)
      win.dd_window_get_size(out.subarray(0, 1) as any, out.subarray(1, 2) as any);
    return { width: out[0]!, height: out[1]! };
  }

  setWindowSize(width: number, height: number): void {
    const f = winMulti.dd_window_secondary_set_size;
    if (f) { f(this.windowHandle, width, height); return; }
    if (this.windowHandle === 0) win.dd_window_set_size(width, height);
  }

  /** Precise refresh rate (millihertz) and content scale factor of the
   *  display the window is on. Millihertz matters on mixed-refresh desktops:
   *  truncating 99.98/143.98Hz to integer Hz measurably mis-paces software
   *  rAF and compounds FIFO backpressure at launch. */
  getDisplayMetrics(): { refreshMillihertz: number; scaleFactor: number } {
    const refresh = new Int32Array(1);
    const scale = new Float32Array(1);
    const precise = winDisplayExt.dd_window_get_display_info_precise;
    if (precise) {
      precise(refresh as any, scale as any);
    } else {
      win.dd_window_get_display_info(refresh as any, scale as any);
      refresh[0] = refresh[0]! * 1000;
    }
    const mhz = refresh[0]! > 0 ? refresh[0]!
      : this.vsyncIntervalMs > 0 ? Math.round(1000_000 / this.vsyncIntervalMs)
      : 0;
    return { refreshMillihertz: mhz, scaleFactor: scale[0] ?? 1.0 };
  }

  /** Refresh rate (Hz) and content scale factor of the display the window is on. */
  getDisplayInfo(): { refreshRate: number; scaleFactor: number } {
    const metrics = this.getDisplayMetrics();
    return { refreshRate: metrics.refreshMillihertz / 1000, scaleFactor: metrics.scaleFactor };
  }

  /** Physical bounds of every currently attached monitor, best-effort. */
  getMonitorBounds(): { x: number; y: number; width: number; height: number }[] {
    const countFn = winDisplayExt.dd_window_get_monitor_count;
    const boundsFn = winDisplayExt.dd_window_get_monitor_bounds;
    if (!countFn || !boundsFn) return [];
    const count = Math.max(0, countFn());
    const out: { x: number; y: number; width: number; height: number }[] = [];
    for (let i = 0; i < count; i++) {
      const v = new Int32Array(4);
      if (boundsFn(i, v.subarray(0, 1) as any, v.subarray(1, 2) as any, v.subarray(2, 3) as any, v.subarray(3, 4) as any) === 1
        && v[2]! > 0 && v[3]! > 0) {
        out.push({ x: v[0]!, y: v[1]!, width: v[2]!, height: v[3]! });
      }
    }
    return out;
  }

  /** Push DD_EVENT_QUIT so the event loop exits through the normal close path. */
  requestQuit(): void {
    win.dd_window_request_quit();
  }

  /**
   * Proceed with closing this window — the same path an unvetoed close takes.
   * Primary: push QUIT (close event + full teardown). Secondary: close event
   * + destroy. Use after a "closerequest" resolves accept — or anywhere a
   * programmatic close is wanted.
   */
  /**
   * Run the vetoable-close path — dispatch a cancelable "closerequest" and
   * apply the policy default when nobody vetoes (lastWindow → close,
   * explicit → hide). Called by the DD_EVENT_CLOSE_REQUEST wire event when
   * the intercept is armed, and directly by apps/tests simulating a close
   * without the OS gesture.
   */
  requestClose(): void {
    const ev = {
      type: "closerequest",
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    this.dispatchEvent(ev);
    if (!ev.defaultPrevented) {
      if (this.closePolicy === "explicit") this.setWindowVisible(false);
      else this.close();
    }
  }

  /** Event-pump counters — iteration/wait/event rates for idle-CPU checks
   *  (damage-gated apps should show near-zero iteration rates when parked). */
  getPumpStats(): { iters: number; waits: number; emptyWaits: number; events: number; dispatches: number } {
    return { ...this.pumpStats };
  }

  close(): void {
    if (this.windowHandle === 0) {
      this.requestQuit();
      return;
    }
    this.running = false;
    this.closeDispatched = true;
    this.dispatchEvent({ type: "close" });
    this.destroy();
  }

  /**
   * Minimum milliseconds between rAF dispatches — the display's refresh
   * interval. Late-initialized so a failed display-info query falls back to
   * 60Hz; reset on window moves (the window may land on a different monitor).
   */
  /** Arm/disarm native vsync ticks (Android Choreographer). No-op off
   *  Android and on platform libs predating the symbol. */
  private setVsyncWanted(w: boolean): void {
    if (!IS_ANDROID || w === this.vsyncWanted) return;
    this.vsyncWanted = w;
    try { win.dd_window_set_vsync_wanted(w ? 1 : 0); } catch { /* older lib */ }
  }

  private frameInterval(): number {
    // The observed vsync cadence wins — on Android it is the only truthful
    // refresh source (winit's refresh query returns nothing).
    if (this.vsyncIntervalMs > 0) return this.vsyncIntervalMs;
    const now = performance.now();
    if (this.frameIntervalMs <= 0 || now - this.frameIntervalCheckedAt > NativeWindow.FRAME_INTERVAL_RECHECK_MS) {
      this.frameIntervalCheckedAt = now;
      const mhz = this.getDisplayMetrics().refreshMillihertz;
      const hz = mhz / 1000;
      if (mhz > 0) {
        const interval = 1000_000 / mhz;
        // current_monitor() flaps when the window straddles displays with
        // different refresh rates (e.g. 360Hz + 100Hz) — each flap used to
        // re-pace the loop every recheck. Require two consecutive agreeing
        // readings before switching; a moved window still converges in ~4s.
        if (this.frameIntervalMs <= 0) {
          log.debug("native-window", `rAF pacing: ${hz}Hz (${interval.toFixed(2)}ms)`);
          this.frameIntervalMs = interval;
        } else if (interval !== this.frameIntervalMs) {
          if (interval === this.pendingFrameInterval) {
            log.debug("native-window", `rAF pacing: ${hz}Hz (${interval.toFixed(2)}ms)`);
            this.frameIntervalMs = interval;
            this.pendingFrameInterval = 0;
          } else {
            this.pendingFrameInterval = interval;
          }
        } else {
          this.pendingFrameInterval = 0;
        }
      } else if (this.frameIntervalMs <= 0) {
        return 1000 / 60;
      }
    }
    return this.frameIntervalMs;
  }

  /** Modal error dialog. */
  showMessageBox(title: string, message: string): void {
    win.dd_window_show_message_box(title, message);
  }

  setClipboardText(text: string): void {
    win.dd_window_set_clipboard(text);
  }

  /** Copy tightly packed RGBA8 pixels as an image (Linux: image/png). */
  setClipboardImage(width: number, height: number, rgba: Uint8Array): boolean {
    const f = winClipboardExt.dd_window_set_clipboard_image_rgba;
    if (!f || rgba.length !== width * height * 4) return false;
    return f(width, height, rgba as any, rgba.length) === 1;
  }

  /** Copy a file object (paste into file managers / attachment targets). */
  setClipboardFile(path: string): boolean {
    const f = winClipboardExt.dd_window_set_clipboard_file;
    return !!f && f(path) === 1;
  }

  getClipboardText(): string {
    const buf = new Uint8Array(4096);
    const len = win.dd_window_get_clipboard(buf as any, buf.length);
    if (len <= 0) return "";
    return new TextDecoder().decode(buf.subarray(0, Math.min(len, buf.length - 1)));
  }

  private runLoop(): void {
    if (!this.running) return;
    this.vsyncTick = false;

    // Opt-in activation retry (see focusRequestAttempts).
    if (this.focusRequestAttempts > 0) {
      if (this.focused) {
        this.focusRequestAttempts = 0;
      } else {
        const nowMs = performance.now();
        if (nowMs - this.lastFocusAttempt > 50) {
          this.lastFocusAttempt = nowMs;
          this.focusRequestAttempts--;
          try {
            const f = winMulti.dd_window_secondary_focus;
            if (f) f(this.windowHandle); else win.dd_window_focus();
          } catch { this.focusRequestAttempts = 0; }
        }
      }
    }

    // Wait on the window event queue up front — wait_event pops a queued event
    // without blocking (the Rust side takes before pumping), so a backlog
    // costs no sleep; it only blocks when the queue is empty. This replaces
    // the old drain-then-wait pair, which paid a second winit pump on every
    // idle iteration:
    //   - no rAF pending → the original 4ms idle poll;
    //   - rAF pending but the frame interval hasn't elapsed → sleep the
    //     remainder of the interval, capped at 4ms so JS timers and the MCP
    //     server stay responsive between frames.
    let waitMs = 4;
    if (!this.surfaceSuspended && this.rafCallbacks.size > 0) {
      const remain = this.lastRafDispatch + this.frameInterval() - (performance.now() - this.startTime);
      // floor() — never overshoot the deadline. The remaining sub-ms tail
      // is absorbed by the setImmediate loop re-checking the dispatch gate.
      waitMs = remain > RAF_DISPATCH_EPSILON_MS ? Math.min(4, Math.floor(remain)) : 0;
    } else {
      // Idle backoff: with no frame work armed the 4ms cap buys nothing but
      // ~250 empty wakeups/sec (the cap exists for JS-side task sources —
      // timers, worker messages, MCP — that can't run while parked in FFI).
      // Ramp the wait on successive quiet iterations so a quiescent app
      // sleeps properly; any event or a re-armed rAF snaps the cadence back
      // via idleLoopStreak=0. Capped at 32ms — damage-gated renderers park
      // their rAF entirely, so a deeper sleep is what drops idle CPU to
      // noise; JS timers only slip while the app is already quiescent.
      waitMs = 4 << Math.min(this.idleLoopStreak, 3);
    }
    // waitMs === 0 means a frame is due — drain without blocking. Otherwise
    // block for waitMs; an event return drains the rest of its burst. A
    // timeout means the wait's pump already drained the OS queue — a
    // follow-up poll would just pay a second pump for nothing.
    const stats = this.pumpStats;
    stats.iters++;
    let eventHandled = false;
    if (waitMs > 0) {
      stats.waits++;
      const wt = win.dd_window_wait_event(sharedEventData as any, waitMs);
      if (wt !== DD_EVENT_NONE) {
        eventHandled = true;
        stats.events++;
        this.routeEvent(wt);
        stats.events += this.drainEvents();
      } else {
        stats.emptyWaits++;
      }
    } else {
      const n = this.drainEvents();
      stats.events += n;
      eventHandled = n > 0;
    }

    // Extent reconcile — every delivery path above trusts winit to report
    // the real extent eventually, but output teardown can re-home/resize
    // the window with no event reaching JS (the stale-extent swapchain
    // then presents unscaled at the top-left of the grown window — a black
    // border bottom/right — and the acquire-failure self-heal never arms
    // because presents keep "succeeding"). inner_size() is ground truth;
    // push it through pendingResize so surface.resize() recomputes CSS
    // dims against the live scale factor and dedupes the no-change case.
    if (this.surface && !this.surfaceSuspended) {
      const nowMs = performance.now();
      if (nowMs - this.lastExtentCheck >= NativeWindow.EXTENT_RECHECK_MS) {
        this.lastExtentCheck = nowMs;
        const sz = this.getWindowSize();
        if (sz.width > 0 && sz.height > 0) {
          if (sz.width !== this.surface.width || sz.height !== this.surface.height) {
            log.warn("native-window",
              `extent reconcile: surface ${this.surface.width}x${this.surface.height} ≠ window ${sz.width}x${sz.height} — re-syncing`);
            this.queuePendingResize(sz.width, sz.height, "reconcile");
          } else if (!this.pendingResize) {
            // Same physical extent — still nudge so a silent scale-factor
            // drift recomputes the surface's CSS dims (deduped inside
            // resize()), but never clobber a real queued resize.
            this.queuePendingResize(sz.width, sz.height, "reconcile");
          }
        }
      }
    }

    // Apply the newest pending resize once — never mid-event-drain, so the
    // surface and window listeners observe a single coherent resize per
    // iteration instead of the raw window-event storm.
    this.flushPendingResize();

    // Dispatch rAF callbacks — at most once per refresh interval (see
    // frameInterval). Callbacks run once per dispatch; anything a callback
    // re-registers lands in the map for the next frame. On Android the
    // surface is dead while suspended — the window stays "open" logically,
    // but frames can't acquire; hold the callbacks until RESUMED rebinds it
    // rather than letting them fault on a stale swapchain.
    const now = performance.now() - this.startTime;
    // Vsync-driven (Android): dispatch on the tick that arrived this
    // iteration so produced frames land on the upcoming vsync boundary. If
    // the tick stream stalls (Choreographer paused, weird driver) fall back
    // to the software clock — a dead ticker must never freeze the app.
    const timerDue = now - this.lastRafDispatch >= this.frameInterval() - RAF_DISPATCH_EPSILON_MS;
    const vsyncStale = now - this.lastVsyncAt > Math.max(50, this.frameInterval() * 3);
    const due = this.vsyncDriven && !vsyncStale ? this.vsyncTick : timerDue;
    // `this.running` may have flipped mid-event-drain (QUIT → destroy) —
    // dispatching rAF on a released surface would fire app frame callbacks
    // against a dead swapchain.
    const dispatched = this.running && !this.surfaceSuspended && this.rafCallbacks.size > 0 && due;
    if (dispatched) {
      // Advance on a fixed grid so sleep/timer jitter doesn't accumulate
      // drift; if we fell more than a frame behind (startup, a long frame,
      // a stall) reset the phase instead of bursting catch-up dispatches.
      this.lastRafDispatch += this.frameInterval();
      if (now - this.lastRafDispatch >= this.frameInterval()) this.lastRafDispatch = now;
      const callbacks = Array.from(this.rafCallbacks.values());
      this.rafCallbacks.clear();
      callbacks.forEach((cb) => {
        try { cb(now); } catch (e) { log.error("native-window", `rAF callback error: ${e}`); }
      });
      // Browser semantics: the canvas auto-presents at end of frame, after
      // the rAF callbacks AND the microtask checkpoint. Renderers driving the
      // surface through AppRenderer already call context.present() (a no-op
      // here — the texture was consumed); bespoke loops (model-viewer,
      // gpu-bench) never call it and rely on auto-present. Deferring a
      // microtask lets synchronous submits and inline promise continuations
      // land before the present; present() itself skips frames that acquired
      // nothing or acquired-but-never-wrote (__ddWritten). present() lives
      // on the webgpu context, not the canvas — getContext returns the
      // NativeCanvasContext that owns the acquired surface texture.
      const ctx = this.surface?.getContext("webgpu") as { present?: () => void } | null;
      if (ctx?.present) queueMicrotask(() => ctx.present!());
      // Callbacks that didn't re-register leave the map empty — disarm the
      // ticker so an idle app stops paying vsync wakeups.
      if (this.rafCallbacks.size === 0) this.setVsyncWanted(false);
    }

    if (dispatched) stats.dispatches++;

    // Idle backoff accounting: work this iteration (an event, a dispatch,
    // or callbacks still armed for next frame) resets the streak, so the
    // 4ms cadence resumes the moment the app wakes. Only a truly quiet
    // iteration deepens the sleep. While surfaceSuspended the armed rAF
    // can't dispatch — don't let it pin the cadence or the loop hot-spins.
    if (eventHandled || dispatched || (!this.surfaceSuspended && this.rafCallbacks.size > 0)) {
      this.idleLoopStreak = 0;
    } else {
      this.idleLoopStreak++;
    }

    // Periodic pump stats — diff the native queue counters and report
    // per-interval loop activity. Residency avg/max is the cross-thread
    // wake latency the condvar design exists to minimize.
    if (NativeWindow.PUMP_STATS && now - this.pumpStatsAt >= 5000) {
      this.pumpStatsAt = now;
      const s = stats;
      const line = `pump 5s Δ iters=${s.iters} waits=${s.waits} empty=${s.emptyWaits} events=${s.events} raf=${s.dispatches} idleStreak=${this.idleLoopStreak}`;
      s.iters = 0; s.waits = 0; s.emptyWaits = 0; s.events = 0; s.dispatches = 0;
      let native = "";
      try {
        win.dd_window_pump_stats(this.pumpStatsBuf as any);
        const prev = this.pumpStatsPrev;
        const buf = this.pumpStatsBuf;
        const dDel = Number(buf[0] - prev[0]);
        const dEmt = Number(buf[1] - prev[1]);
        const dSum = Number(buf[2] - prev[2]);
        prev.set(buf);
        const avg = dDel > 0 ? (dSum / dDel).toFixed(1) : "0";
        native = ` | native delivered=${dDel} empty=${dEmt} avgResidency=${avg}us maxResidency=${buf[3]}us`;
      } catch { /* older shims lack the symbol */ }
      log.info("native-window", line + native);
    }

    // Process wgpu events (for async callback delivery), then poll the
    // device-lost flag on every live device — this is what resolves
    // GPUDevice.lost on native (AppRenderer recovery hooks off that).
    // Skipped once running stops: QUIT already tore the surface down and
    // device handles may be mid-destroy.
    if (this.running) {
      const instancePtr = (globalThis as any).__wgpuInstancePtr ?? 0;
      if (instancePtr) {
        wgpu.wgpu_shim_process_events(instancePtr);
      }
      ensureDeviceLostPoll();
      try { pollLiveDevicesLost?.(); } catch { /* poll is best-effort */ }
    }

    // Schedule next frame
    scheduleImmediate(() => this.runLoop());
  }

  /** Pop queued window events until the queue is empty. With take-before-pump
   *  in the shim, a backlog costs zero winit pumps — only the final empty
   *  take pumps (and returns whatever that pump enqueued). Returns the
   *  number of events handled (for idle-backoff accounting). */
  private drainEvents(): number {
    let eventType: number;
    let handled = 0;
    do {
      eventType = win.dd_window_poll_event(sharedEventData as any);
      if (eventType !== DD_EVENT_NONE) {
        handled++;
        this.routeEvent(eventType);
      }
    } while (eventType !== DD_EVENT_NONE);
    return handled;
  }

  private modifiers(mod: number) {
    return {
      shiftKey: (mod & KMOD_SHIFT) !== 0,
      ctrlKey: (mod & KMOD_CTRL) !== 0,
      altKey: (mod & KMOD_ALT) !== 0,
      metaKey: (mod & KMOD_GUI) !== 0,
    };
  }

  /**
   * DOM-parity dispatch for pointer input: the surface is the event target
   * (canvas listeners — RendererInputBus, InputManager mouse tracking), the
   * window sees the bubbled event (window-level listeners — UI router,
   * bus key/up handlers). MiniEventTarget has no real bubbling, so we
   * dispatch the same event object to both, target first.
   */
  private cancelTouchLongPress(): void {
    if (this.touchLongPressTimer !== null) {
      clearTimeout(this.touchLongPressTimer);
      this.touchLongPressTimer = null;
    }
    this.touchLongPress = null;
  }

  private armTouchLongPress(id: number, x: number, y: number): void {
    this.cancelTouchLongPress();
    this.touchLongPress = { id, x, y, fired: false };
    this.touchLongPressTimer = setTimeout(() => {
      const lp = this.touchLongPress;
      if (!lp || lp.id !== id) return;
      lp.fired = true;
      this.touchLongPressTimer = null;
      const common = {
        clientX: lp.x,
        clientY: lp.y,
        movementX: 0,
        movementY: 0,
        ...this.modifiers(0),
        preventDefault: () => {},
        stopPropagation: () => {},
        stopImmediatePropagation: () => {},
      };
      const pointer = {
        ...common,
        pointerId: TOUCH_POINTER_BASE + lp.id,
        pointerType: "touch",
        isPrimary: true,
        width: 1,
        height: 1,
      };
      // Custom GPU surfaces key context menus off the right-button pointer
      // transition. DOM parity additionally wants the contextmenu event;
      // dispatching both here keeps Blitz chrome and canvas-style surfaces on
      // one mobile gesture without requiring every app to implement a timer.
      this.dispatchInputEvent({
        ...pointer,
        type: "pointerdown",
        button: 2,
        buttons: 2,
        pressure: 0.5,
      });
      this.dispatchInputEvent({
        ...pointer,
        type: "pointerup",
        button: 2,
        buttons: 0,
        pressure: 0,
      });
      this.dispatchInputEvent({
        ...common,
        type: "contextmenu",
        button: 2,
        buttons: 2,
      });
    }, NativeWindow.TOUCH_LONG_PRESS_MS);
  }

  private dispatchInputEvent(event: any): void {
    this.surface?.dispatchEvent(event);
    // MiniEventTarget sets __miniStop when a surface listener calls
    // stopPropagation — skip the window dispatch (DOM bubble semantics).
    if (!event?.__miniStop) this.dispatchEvent(event);
  }

  /** Fire `pointerType` then `mouseType` (DOM order), each on target+window. */
  private dispatchPointerAndMouse(pointerType: string, pointerEvent: any, mouseEvent: any): void {
    pointerEvent.type = pointerType;
    this.dispatchInputEvent(pointerEvent);
    this.dispatchInputEvent(mouseEvent);
  }

  /** Physical-px → canvas coordinate space (backing-buffer px). Input
   *  arrives in window physical px; UI hit-testing/compositing run in
   *  buffer px, which differ when buffer < physical (Android dpr cap). */
  private mapX(x: number): number { return this.surface ? this.surface.toBufferX(x) : x; }
  private mapY(y: number): number { return this.surface ? this.surface.toBufferY(y) : y; }

  /** Apply the newest coalesced resize (see pendingResize). */
  private flushPendingResize(): void {
    const r = this.pendingResize;
    this.pendingResize = null;
    if (!r || !this.running) return;
    try {
      // The window-level event fires only on a real extent change — the
      // periodic reconcile + scale nudges push same-size resizes that the
      // surface dedupes, and listeners (window-state persistence) must not
      // see phantom resizes.
      const changed = this.surface?.resize(r.width, r.height) ?? true;
      if (changed) this.dispatchEvent({ type: "resize", width: r.width, height: r.height });
    } catch (e) {
      log.error("native-window", `resize failed (${r.width}x${r.height}): ${e}`);
    }
  }

  /** Route a popped event to its owning window by the handle in slot 15 —
   *  one shared queue feeds every window's loop, and whichever instance pops
   *  an event forwards it. Handles are 0/1/2…; an unknown wid falls back to
   *  the primary, then to the popper. */
  private routeEvent(eventType: number): void {
    const wid = sharedEventView[15] ?? 0;
    const target = NativeWindow.byHandle.get(wid)
      ?? NativeWindow.byHandle.get(0)
      ?? this;
    target.safeHandleEvent(eventType, sharedEventView, sharedEventFloatView);
  }

  /** Dispatch one window event; a throwing handler must not kill the loop —
   *  without this, a single bad event strands the whole window frozen. */
  private safeHandleEvent(eventType: number, eventView: Int32Array, floatView: Float32Array): void {
    try {
      this.handleEvent(eventType, eventView, floatView);
    } catch (e) {
      log.error("native-window", `event ${eventType} handler error: ${e}`);
    }
  }

  private handleEvent(eventType: number, eventView: Int32Array, floatView: Float32Array): void {
    switch (eventType) {
      case DD_EVENT_NONE:
        break;

      case DD_EVENT_QUIT:
        this.running = false;
        this.closeDispatched = true;
        this.dispatchEvent({ type: "close" });
        // Destroy the OS window NOW — the close listeners only kick off
        // async teardown (session, workers, device handles). A window left
        // mapped-but-unpumped for that whole stretch is what the WM reports
        // as "not responding"; dropping it reads as an instant close.
        // destroy() is idempotent — host.destroy()'s later call is a no-op.
        this.destroy();
        break;

      case DD_EVENT_WINDOW_CLOSE:
        // Secondary-window close — same unmap/close-event/drop choreography
        // as QUIT, but scoped to this window: no process teardown.
        this.close();
        break;

      case DD_EVENT_CLOSE_REQUEST:
        this.requestClose();
        break;

      case DD_EVENT_OCCLUDED:
        // OS reports the window fully covered/hidden (or revealed again).
        // Damage-gated renderers can park frame production entirely.
        this.dispatchEvent({ type: "occluded", occluded: eventView[0] !== 0 });
        break;

      case DD_EVENT_THEME_CHANGED: {
        const code = eventView[0];
        const theme = code === 1 ? "light" : code === 2 ? "dark" : "unknown";
        this.dispatchEvent({ type: "themechanged", theme });
        break;
      }

      case DD_EVENT_DIALOG_RESULT:
        // A dd_dialog_* picker resolved on its detached thread — req_id +
        // kind arrive in slots; the selected paths are pulled separately
        // (dd_dialog_result_paths). Routed to every listener that
        // registered for "dialogresult"; the bridge's dialog helper owns
        // resolution by req_id.
        this.dispatchEvent({
          type: "dialogresult",
          reqId: eventView[0],
          kind: eventView[1],
        });
        break;

      case DD_EVENT_MENU_ACTION:
        // A native menu item was activated — the id is pulled with
        // dd_menu_next_action by the bridge's menus helper (payload
        // arrives out-of-band; the event is just the wake-up).
        this.dispatchEvent({ type: "menuaction" });
        break;

      case DD_EVENT_TRAY_EVENT:
        // Tray pointer event — kind/button/state + screen position.
        this.dispatchEvent({
          type: "trayevent",
          kind: eventView[0],
          button: eventView[1],
          state: eventView[2],
          x: eventView[3],
          y: eventView[4],
        });
        break;

      case DD_EVENT_HOTKEY:
        // Global key grab (XGrabKey) — not window-scoped; invoke the
        // registered callback via the global-hotkeys registry.
        fireGlobalHotkey(eventView[0]);
        break;

      case DD_EVENT_FOCUS_LOST:
        this.focused = false;
        // Engagement lapses with focus — re-locking after refocus requires
        // a fresh gesture just like the first lock did.
        this.gestureSeen = false;
        // Release the cursor grab — focus loss (alt-tab, clicking another
        // window) is the standard escape hatch, and a grab on an unfocused
        // window traps the pointer with no recourse. The Rust shim drops
        // the OS-level grab on its own; going through exitPointerLock here
        // keeps JS-side state coherent (_pointerLocked) and fires
        // pointerlockchange so apps see the unlock. Release is permanent — browsers require
        // re-engagement after lock loss, so the grab is NOT restored on
        // refocus (inputGrabWanted is cleared via grabInput(false)).
        if (this.surface?.pointerLocked) this.surface.exitPointerLock();
        else this.grabInput(false);
        // Clear pressed-key tracking so keys don't get "stuck" when focus is
        // lost mid-press, and notify listeners (DOM "blur").
        this.pressedKeys.clear();
        this.dispatchEvent({ type: "blur" });
        break;

      case DD_EVENT_FOCUS_GAINED:
        this.focused = true;
        // Apply a grab that was deferred while unfocused (e.g. an app's
        // boot-time requestPointerLock landing before the WM focused us).
        // Still gated on a gesture — refocus alone never captures.
        this.applyPendingGrab();
        this.focusGainedAt = performance.now();
        this.dispatchEvent({ type: "focus" });
        break;

      case DD_EVENT_MOVED: {
        // The window may have landed on a different monitor — re-query the
        // refresh rate the rAF pacing interval is derived from.
        this.frameIntervalMs = 0;
        // A crossing can change the surface's scale factor with no Resized
        // (and backends don't always emit ScaleFactorChanged for output
        // re-homing). Nudge pendingResize so the surface recomputes its CSS
        // dims against the live factor — deduped when nothing changed.
        const sz = this.getWindowSize();
        if (sz.width > 0 && sz.height > 0) this.queuePendingResize(sz.width, sz.height, "reconcile");
        this.dispatchEvent({ type: "moved", x: eventView[0], y: eventView[1] });
        break;
      }

      case DD_EVENT_SCALE_CHANGED: {
        // DPI scale changed (OS scale setting or monitor crossing). Resized
        // usually follows with the new physical extent, but the CSS-px
        // clientWidth changes immediately — nudge the surface now so it
        // recomputes and re-fires "resize" even when no Resized arrives.
        // (Also re-fires CanvasResizeWatcher, which re-reads the live DPR.)
        const sz = this.getWindowSize();
        if (sz.width > 0 && sz.height > 0) this.queuePendingResize(sz.width, sz.height, "reconcile");
        this.dispatchEvent({ type: "scale-changed", scaleFactor: floatView[0] });
        break;
      }

      case DD_EVENT_DROP_FILE: {
        // slot14 is the out-of-band payload id on current native libs; bytes
        // 0..55 remain a legacy inline preview for older libs/consumers.
        const bytes = new Uint8Array(eventView.buffer, eventView.byteOffset, eventView.byteLength);
        const payload = pullDropPayload(eventView[14] ?? 0, bytes, winDrop.dd_window_drop_path as DropPathPull | undefined);
        if (payload.path) this.dispatchEvent({
          type: "dropfile",
          path: payload.path,
          paths: [payload.path],
          pathBytes: payload.pathBytes,
          pathsBytes: payload.pathBytes ? [payload.pathBytes] : undefined,
        });
        break;
      }

      case DD_EVENT_KEY_DOWN: {
        const keycode = eventView[0];
        const mod = eventView[1];
        // Prefer the shim's repeat flag; fall back to our pressed-key set for
        // drivers that don't report it.
        const repeat = eventView[2] !== 0 || this.pressedKeys.has(keycode);
        this.pressedKeys.add(keycode);
        // A real keypress is engagement — unlock a pending grab before the
        // keydown reaches listeners, so requestPointerLock() inside a
        // keybind handler applies immediately.
        this.gestureSeen = true;
        this.applyPendingGrab();
        const domKeyCode = keycodeToDomCode(keycode);
        this.dispatchEvent({
          type: "keydown",
          keyCode: domKeyCode,
          key: domKey(keycode, eventView[3]),
          code: keycodeToCode(keycode),
          repeat,
          ...this.modifiers(mod),
          preventDefault: () => {},
          stopPropagation: () => {},
          stopImmediatePropagation: () => {},
        });
        // Android IME key events arrive through NativeInputConnection's
        // sendKeyEvent path with no winit WindowEvent::KeyboardInput.text
        // companion. Emit the same keydown → textinput ordering real desktop
        // input uses; IMEs that instead call commitText never emit this key
        // event, so the paths do not double-insert.
        if (IS_ANDROID) {
          const logicalCp = eventView[3]!;
          const chorded = (mod & KMOD_GUI) !== 0
            || (mod & KMOD_CTRL) !== 0 && (mod & KMOD_ALT) === 0;
          if (!chorded && logicalCp >= 0x20 && logicalCp <= 0x10ffff
            && !(logicalCp >= 0xd800 && logicalCp <= 0xdfff) && logicalCp !== 0x7f) {
            this.dispatchEvent({ type: "textinput", text: String.fromCodePoint(logicalCp) });
          }
        }
        break;
      }

      case DD_EVENT_KEY_UP: {
        const keycode = eventView[0];
        const mod = eventView[1];
        this.pressedKeys.delete(keycode);
        const domKeyCode = keycodeToDomCode(keycode);
        this.dispatchEvent({
          type: "keyup",
          keyCode: domKeyCode,
          key: domKey(keycode, eventView[3]),
          code: keycodeToCode(keycode),
          repeat: false,
          ...this.modifiers(mod),
          preventDefault: () => {},
          stopPropagation: () => {},
          stopImmediatePropagation: () => {},
        });
        break;
      }

      case DD_EVENT_MOUSE_MOVE: {
        const x = this.mapX(eventView[0]);
        const y = this.mapY(eventView[1]);
        const xrel = eventView[2];
        const yrel = eventView[3];
        const buttons = wireButtonsToDom(eventView[4]);
        const mod = eventView[5];
        const base = {
          clientX: x,
          clientY: y,
          movementX: xrel,
          movementY: yrel,
          buttons,
          ...this.modifiers(mod),
          preventDefault: () => {},
          stopPropagation: () => {},
          stopImmediatePropagation: () => {},
        };
        // DOM parity: the pointer event fires first, then its compat mouse
        // event; both target the canvas and bubble to window. Engine code
        // listens on either (RendererInputBus → pointer*, InputManager →
        // mouse*), so both must exist on both targets.
        this.dispatchPointerAndMouse("pointermove", {
          ...base,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          pressure: buttons !== 0 ? 0.5 : 0,
          width: 1,
          height: 1,
        }, { ...base, type: "mousemove" });
        break;
      }

      case DD_EVENT_MOUSE_DOWN: {
        const x = this.mapX(eventView[0]);
        const y = this.mapY(eventView[1]);
        const button = eventView[2];
        const buttons = wireButtonsToDom(eventView[3]);
        const mod = eventView[4];
        const domButton = button - 1; // wire: 1=l,2=m,3=r → DOM: 0=l,1=m,2=r
        // A real click is engagement — mark it before dispatch so a
        // requestPointerLock() inside a pointerdown/mousedown listener
        // applies immediately, and a boot-time pending request captures on
        // this click (the "player clicks the window" gate).
        this.gestureSeen = true;
        this.applyPendingGrab();
        const base = {
          clientX: x,
          clientY: y,
          button: domButton,
          buttons,
          ...this.modifiers(mod),
          preventDefault: () => {},
          stopPropagation: () => {},
          stopImmediatePropagation: () => {},
        };
        this.dispatchPointerAndMouse("pointerdown", {
          ...base,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          pressure: 0.5,
          width: 1,
          height: 1,
        }, { ...base, type: "mousedown" });
        this.lastMouseDown = { button: domButton };
        // DOM dispatches "contextmenu" on right-button press.
        if (domButton === 2) {
          this.dispatchEvent({
            type: "contextmenu",
            clientX: x,
            clientY: y,
            button: domButton,
            buttons,
            ...this.modifiers(mod),
            preventDefault: () => {},
            stopPropagation: () => {},
          });
        }
        break;
      }

      case DD_EVENT_MOUSE_UP: {
        const x = this.mapX(eventView[0]);
        const y = this.mapY(eventView[1]);
        const button = eventView[2];
        const buttons = wireButtonsToDom(eventView[3]);
        const mod = eventView[4];
        const base = {
          clientX: x,
          clientY: y,
          button: button - 1,
          buttons,
          ...this.modifiers(mod),
          preventDefault: () => {},
          stopPropagation: () => {},
          stopImmediatePropagation: () => {},
        };
        this.dispatchPointerAndMouse("pointerup", {
          ...base,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          pressure: 0,
          width: 1,
          height: 1,
        }, { ...base, type: "mouseup" });
        // DOM parity: mouseup after a mousedown on the same button fires a
        // "click" on the common target (always the canvas here — the surface
        // is the only pointer target), and a second click within 500ms at
        // ~the same spot fires "dblclick". Without this, listeners that gate
        // pointer lock / UI activation on click never run.
        // The press that (re)focused the window doesn't count — otherwise
        // focusing the app window with a click would immediately lock the
        // pointer / activate whatever UI sits under the cursor.
        const isFocusClick = performance.now() - this.focusGainedAt < NativeWindow.FOCUS_CLICK_SUPPRESS_MS;
        if (this.lastMouseDown?.button === base.button && !isFocusClick) {
          const now = performance.now();
          if (
            base.button === this.lastClickButton
            && now - this.lastClickAt < 500
            && Math.abs(x - this.lastClickX) < 5
            && Math.abs(y - this.lastClickY) < 5
          ) {
            this.clickCount++;
          } else {
            this.clickCount = 1;
          }
          this.lastClickAt = now;
          this.lastClickButton = base.button;
          this.lastClickX = x;
          this.lastClickY = y;
          this.dispatchInputEvent({ ...base, type: "click", detail: this.clickCount });
          if (this.clickCount === 2) {
            this.dispatchInputEvent({ ...base, type: "dblclick", detail: this.clickCount });
          }
        }
        this.lastMouseDown = null;
        break;
      }

      case DD_EVENT_WHEEL: {
        // The wire format reports wheel movement in detents (+y = scrolled up/away);
        // DOM WheelEvent reports pixels (+deltaY = scrolled down) at ~100px
        // per detent. Flip Y and scale both axes so
        // pixel-based consumers (scroll panels, camera zoom) behave the same
        // as on the DOM path. Precise (fractional) detents come through in
        // floatView for hi-res scroll devices.
        const mod = eventView[2];
        this.dispatchInputEvent({
          type: "wheel",
          deltaX: floatView[0] * WHEEL_PIXELS_PER_DETENT,
          deltaY: -floatView[1] * WHEEL_PIXELS_PER_DETENT,
          deltaMode: 0, // DOM_DELTA_PIXEL
          clientX: this.mapX(eventView[3]), // mouse_x/mouse_y in slots 3/4 (native-rs/src/window/events.rs)
          clientY: this.mapY(eventView[4]),
          ...this.modifiers(mod),
          preventDefault: () => {},
          stopPropagation: () => {},
          stopImmediatePropagation: () => {},
        });
        break;
      }

      case DD_EVENT_RESIZE:
        // Coalesced — applied once per loop iteration by flushPendingResize().
        // Older native libs can still forward 0×0 minimize transients; those
        // are occlusion, not a real resize, and must never clobber a valid
        // queued extent.
        if (eventView[0]! > 0 && eventView[1]! > 0) {
          this.queuePendingResize(eventView[0]!, eventView[1]!, "event");
        }
        break;

      case DD_EVENT_TEXT_INPUT: {
        const text = pullTextPayload(
          eventView[14] ?? 0,
          new Uint8Array(sharedEventData, 0, 32),
          winText.dd_window_text_payload as TextPayloadPull | undefined,
        );
        this.dispatchEvent({ type: "textinput", text });
        break;
      }

      case DD_EVENT_IME_PREEDIT: {
        const text = pullTextPayload(
          eventView[14] ?? 0,
          new Uint8Array(sharedEventData, 0, 32),
          winText.dd_window_text_payload as TextPayloadPull | undefined,
        );
        const cursorStart = eventView[0]! >= 0 ? eventView[0]! : null;
        const cursorEnd = eventView[1]! >= 0 ? eventView[1]! : null;
        this.dispatchEvent({ type: "imepreedit", text, cursorStart, cursorEnd });
        break;
      }

      case DD_EVENT_TOUCH: {
        // Wire slots: [phase, x, y, id] — phase 0=down 1=move 2=up 3=cancel.
        const phase = eventView[0];
        const rawX = eventView[1];
        const rawY = eventView[2];
        const x = this.mapX(rawX);
        const y = this.mapY(rawY);
        const id = eventView[3];
        const type = phase === 0 ? "pointerdown"
          : phase === 1 ? "pointermove"
          : phase === 2 ? "pointerup"
          : "pointercancel";
        // Deltas in raw physical px (same space as the mouse path's xrel).
        const lastTouch = this.lastTouchPos.get(id);
        const movementX = lastTouch ? rawX - lastTouch[0] : 0;
        const movementY = lastTouch ? rawY - lastTouch[1] : 0;
        if (phase === 2 || phase === 3) this.lastTouchPos.delete(id);
        else this.lastTouchPos.set(id, [rawX, rawY]);
        const hadPrimaryTouch = this.primaryTouchId !== null;
        if (phase === 0 && !hadPrimaryTouch) this.primaryTouchId = id;
        // Touch contact is engagement too (see MOUSE_DOWN).
        if (phase === 0) { this.gestureSeen = true; this.applyPendingGrab(); }
        const isPrimary = this.primaryTouchId === id;
        if (phase === 0 && isPrimary) this.armTouchLongPress(id, x, y);
        // A second contact is a scroll/pinch gesture, not a long press.
        if (phase === 0 && hadPrimaryTouch && !isPrimary) this.cancelTouchLongPress();
        const activeLongPress = isPrimary && this.touchLongPress?.id === id ? this.touchLongPress : null;
        if (phase === 1 && activeLongPress && !activeLongPress.fired) {
          const dx = x - activeLongPress.x;
          const dy = y - activeLongPress.y;
          if (Math.hypot(dx, dy) > NativeWindow.TOUCH_LONG_PRESS_SLOP_PX) this.cancelTouchLongPress();
        }
        const longPressFired = phase === 2 && activeLongPress?.fired === true;
        const down = phase === 0 || phase === 1;
        const base = {
          clientX: x,
          clientY: y,
          movementX,
          movementY,
          button: 0,
          buttons: down ? 1 : 0,
          ...this.modifiers(0),
          preventDefault: () => {},
          stopPropagation: () => {},
          stopImmediatePropagation: () => {},
        };
        this.dispatchInputEvent({
          ...base,
          type,
          pointerId: TOUCH_POINTER_BASE + id,
          pointerType: "touch",
          isPrimary,
          pressure: down ? 0.5 : 0,
          width: 1,
          height: 1,
        });
        // DOM parity: the primary touch also fires compat mouse events —
        // engine input paths (InputManager, ui drag) listen on mouse events
        // and must keep working on touch-only devices.
        if (isPrimary && phase !== 3) {
          const mouseType = phase === 0 ? "mousedown" : phase === 1 ? "mousemove" : "mouseup";
          this.dispatchInputEvent({ ...base, type: mouseType });
          if (phase === 0) this.lastMouseDown = { button: 0 };
          if (phase === 2 && this.lastMouseDown) {
            // A completed long press is the context gesture; its trailing
            // release must not also activate whatever sits under the finger.
            if (!longPressFired) this.dispatchInputEvent({ ...base, type: "click", detail: 1 });
            this.lastMouseDown = null;
          }
        }
        if ((phase === 2 || phase === 3) && isPrimary) {
          this.cancelTouchLongPress();
          this.primaryTouchId = null;
        }
        break;
      }

      case DD_EVENT_VSYNC: {
        // slot0: wrapping u32 of vsync microseconds. Deltas feed the refresh
        // estimate (EMA, skipping gaps like suspend/resume boundaries) and
        // flag the tick for this iteration's rAF dispatch.
        const micros = eventView[0]! >>> 0;
        const prev = this.lastVsyncMicros;
        this.lastVsyncMicros = micros;
        this.lastVsyncAt = performance.now() - this.startTime;
        this.vsyncDriven = true;
        this.vsyncTick = true;
        if (prev !== 0) {
          const deltaMs = ((micros - prev + 0x1_0000_0000) % 0x1_0000_0000) / 1000;
          if (deltaMs > 0 && deltaMs < (this.vsyncIntervalMs > 0 ? this.vsyncIntervalMs * 3 : 100)) {
            this.vsyncIntervalMs = this.vsyncIntervalMs > 0
              ? this.vsyncIntervalMs * 0.85 + deltaMs * 0.15
              : deltaMs;
          }
        }
        break;
      }

      case DD_EVENT_SUSPENDED: {
        // The OS destroyed the ANativeWindow — the wgpu surface is already
        // dead on the Rust side (CTX.window dropped first). Unconfigure +
        // release at the FFI level only: the context keeps its cached
        // device/format so RESUMED can reconfigure the fresh surface without
        // renderer involvement.
        if (this.surfacePtr) {
          try { wgpu.wgpu_shim_surface_unconfigure(this.surfacePtr); } catch { /* best-effort */ }
          try { wgpu.wgpu_shim_release_surface(this.surfacePtr); } catch { /* best-effort */ }
          this.surfacePtr = 0;
        }
        this.surface?.rebindSurface(0);
        this.surfaceSuspended = true;
        this.setVsyncWanted(false);
        this.dispatchEvent({ type: "suspend" });
        break;
      }

      case DD_EVENT_RESUMED: {
        if (this.surfaceSuspended) {
          // The Rust side re-created the Window — make a fresh wgpu surface
          // and rebind the canvas context; the next acquire lazily
          // reconfigures the swapchain (rebindSurface zeroes configured dims).
          const instance = (globalThis as any).__wgpuInstancePtr ?? 0;
          this.surfacePtr = win.dd_window_create_wgpu_surface(instance, this.windowHandle) as unknown as number;
          this.surface?.rebindSurface(this.surfacePtr);
          const sz = this.getWindowSize();
          if (sz.width > 0 && sz.height > 0) {
            this.queuePendingResize(sz.width, sz.height, "reconcile");
          }
        }
        this.surfaceSuspended = false;
        this.setVsyncWanted(this.rafCallbacks.size > 0);
        this.dispatchEvent({ type: "resume" });
        break;
      }
    }
  }

  destroy(): void {
    // Re-entrant: the QUIT handler destroys the window immediately, then
    // host.destroy() calls this again during GPU teardown — a second pass
    // would double-release the surface/window.
    if (this.destroyed) return;
    this.destroyed = true;
    this.running = false;
    try { this.splash?.stop(); } catch { /* best-effort */ }
    this.splash = null;
    // Unconfigure then release the wgpu surface before destroying the
    // window — the surface holds a reference to the native window handle.
    try { this.surface?.getContext("webgpu")?.unconfigure(); } catch { /* best-effort */ }
    if (this.surfacePtr) {
      try { wgpu.wgpu_shim_release_surface(this.surfacePtr); } catch { /* best-effort */ }
      this.surfacePtr = 0;
    }
    // Invalidate the pointer copies held by the canvas + canvas context —
    // anything still referencing them (renderer, resize watcher, pending
    // capture) would otherwise pass the freed handle back into the FFI.
    this.surface?.rebindSurface(0);
    this.surface = null;
    NativeWindow.byHandle.delete(this.windowHandle);
    const wd = winMulti.dd_window_secondary_destroy;
    if (wd && this.windowHandle !== 0) {
      wd(this.windowHandle);
    } else {
      // Primary teardown (or a lib predating the window family) — the full
      // destroy path also clears every secondary.
      win.dd_window_destroy();
    }
  }

  /** Click-through toggle (overlay interactivity switch). false = cursor
   *  events fall through to windows below. Returns false when the lib or
   *  compositor doesn't support it. */
  setClickThrough(on: boolean): boolean {
    const f = winMulti.dd_window_secondary_set_hittest;
    if (!f) return false;
    return f(this.windowHandle, on ? 0 : 1) === 0;
  }

  /** Show/hide without destroying (overlay visibility toggle). */
  setWindowVisible(visible: boolean): void {
    const f = winMulti.dd_window_secondary_set_visible;
    if (f) f(this.windowHandle, visible ? 1 : 0);
  }

  /** Z-order band — overlay pins itself above normal windows. */
  setAlwaysOnTop(on: boolean): void {
    const f = winMulti.dd_window_secondary_set_level;
    if (f) f(this.windowHandle, on ? 1 : 0);
  }

  setDecorations(on: boolean): void {
    const f = winMulti.dd_window_secondary_set_decorations;
    if (f) { f(this.windowHandle, on ? 1 : 0); return; }
  }

  /** Iconify/restore the window. */
  setMinimized(on: boolean): void {
    winDesktop.dd_window_secondary_set_minimized?.(this.windowHandle, on ? 1 : 0);
  }

  setMaximized(on: boolean): void {
    winDesktop.dd_window_secondary_set_maximized?.(this.windowHandle, on ? 1 : 0);
  }

  isMaximized(): boolean {
    return (winDesktop.dd_window_secondary_is_maximized?.(this.windowHandle) ?? 0) !== 0;
  }

  /** Toggle the resize affordance (old libs: no-op). */
  setResizable(on: boolean): void {
    winDesktop.dd_window_secondary_set_resizable?.(this.windowHandle, on ? 1 : 0);
  }

  /** Min/max inner size in physical px; 0,0 clears the bound. */
  setMinSize(w: number, h: number): void {
    winDesktop.dd_window_secondary_set_min_size?.(this.windowHandle, w, h);
  }

  setMaxSize(w: number, h: number): void {
    winDesktop.dd_window_secondary_set_max_size?.(this.windowHandle, w, h);
  }

  /** Taskbar/dock attention request — urgent bounces until focused where
   *  the platform supports it. */
  requestAttention(urgent = false): void {
    winDesktop.dd_window_secondary_request_attention?.(this.windowHandle, urgent ? 1 : 0);
  }

  /** Apply a standard CSS cursor name to this window. Returns false on old
   *  native libs / unknown names. Primarily for embedded web views, where
   *  the page-reported cursor cannot affect the host window by itself. */
  setCursor(cursor: string): boolean {
    try { return (winCursor.dd_window_secondary_set_cursor?.(this.windowHandle, cursor) ?? 0) === 1; }
    catch { return false; }
  }

  /** Effective window theme — "light" | "dark" | "unknown" (absent lib or
   *  platform doesn't report). */
  getTheme(): "light" | "dark" | "unknown" {
    const t = winDesktop.dd_window_secondary_get_theme?.(this.windowHandle) ?? 0;
    return t === 1 ? "light" : t === 2 ? "dark" : "unknown";
  }

  /** Arm/disarm the vetoable close path. Armed: an OS close request emits
   *  "closerequest" (cancelable) and the window stays mapped — nothing
   *  closes unless a listener accepts. Disarmed: the legacy hide-then-quit
   *  path. Old libs: no-op (the legacy path still works). */
  setCloseIntercept(on: boolean): void {
    winDesktop.dd_window_secondary_set_close_intercept?.(this.windowHandle, on ? 1 : 0);
  }
}

// ── Wire keycode → DOM KeyboardEvent mapping ──
// Wire keycodes (SDL3-derived): printable chars are ASCII (a-z, 0-9, punctuation, space),
// special keys are scancode | (1<<30) = 0x40000000+.
// NOTE: DOM `key`/`code`/`keyCode` are three different fields:
//   key  = "w", "Shift", "Escape"   (typed value, layout-dependent)
//   code = "KeyW", "ShiftLeft"      (physical position — what apps bind on)
//   keyCode = 87, 16, 27            (deprecated numeric)
const KC_SC = 0x40000000; // scancode-to-keycode base bit

// keycode → [domKey, domCode, domKeyCode]
const SPECIAL_KEYS: Record<number, [string, string, number]> = {
  // ASCII-range specials (keycodes 8-127 share their ASCII value)
  8:   ["Backspace", "Backspace", 8],
  9:   ["Tab", "Tab", 9],
  13:  ["Enter", "Enter", 13],
  27:  ["Escape", "Escape", 27],
  32:  [" ", "Space", 32],
  45:  ["-", "Minus", 189],
  61:  ["=", "Equal", 187],
  91:  ["[", "BracketLeft", 219],
  93:  ["]", "BracketRight", 221],
  92:  ["\\", "Backslash", 220],
  59:  [";", "Semicolon", 186],
  39:  ["'", "Quote", 222],
  96:  ["`", "Backquote", 192],
  44:  [",", "Comma", 188],
  46:  [".", "Period", 190],
  47:  ["/", "Slash", 191],
  127: ["Delete", "Delete", 46],
  // Scancode-based specials
  [KC_SC + 57]:  ["CapsLock", "CapsLock", 20],          // CAPSLOCK
  [KC_SC + 58]:  ["F1", "F1", 112],
  [KC_SC + 59]:  ["F2", "F2", 113],
  [KC_SC + 60]:  ["F3", "F3", 114],
  [KC_SC + 61]:  ["F4", "F4", 115],
  [KC_SC + 62]:  ["F5", "F5", 116],
  [KC_SC + 63]:  ["F6", "F6", 117],
  [KC_SC + 64]:  ["F7", "F7", 118],
  [KC_SC + 65]:  ["F8", "F8", 119],
  [KC_SC + 66]:  ["F9", "F9", 120],
  [KC_SC + 67]:  ["F10", "F10", 121],
  [KC_SC + 68]:  ["F11", "F11", 122],
  [KC_SC + 69]:  ["F12", "F12", 123],
  [KC_SC + 70]:  ["PrintScreen", "PrintScreen", 44],
  [KC_SC + 71]:  ["ScrollLock", "ScrollLock", 145],
  [KC_SC + 72]:  ["Pause", "Pause", 19],
  [KC_SC + 73]:  ["Insert", "Insert", 45],
  [KC_SC + 74]:  ["Home", "Home", 36],
  [KC_SC + 75]:  ["PageUp", "PageUp", 33],
  [KC_SC + 77]:  ["End", "End", 35],
  [KC_SC + 78]:  ["PageDown", "PageDown", 34],
  [KC_SC + 79]:  ["ArrowRight", "ArrowRight", 39],
  [KC_SC + 80]:  ["ArrowLeft", "ArrowLeft", 37],
  [KC_SC + 81]:  ["ArrowDown", "ArrowDown", 40],
  [KC_SC + 82]:  ["ArrowUp", "ArrowUp", 38],
  // Numpad
  [KC_SC + 83]:  ["NumLock", "NumLock", 144],
  [KC_SC + 84]:  ["/", "NumpadDivide", 111],
  [KC_SC + 85]:  ["*", "NumpadMultiply", 106],
  [KC_SC + 86]:  ["-", "NumpadSubtract", 109],
  [KC_SC + 87]:  ["+", "NumpadAdd", 107],
  [KC_SC + 88]:  ["Enter", "NumpadEnter", 13],
  [KC_SC + 89]:  ["1", "Numpad1", 97],
  [KC_SC + 90]:  ["2", "Numpad2", 98],
  [KC_SC + 91]:  ["3", "Numpad3", 99],
  [KC_SC + 92]:  ["4", "Numpad4", 100],
  [KC_SC + 93]:  ["5", "Numpad5", 101],
  [KC_SC + 94]:  ["6", "Numpad6", 102],
  [KC_SC + 95]:  ["7", "Numpad7", 103],
  [KC_SC + 96]:  ["8", "Numpad8", 104],
  [KC_SC + 97]:  ["9", "Numpad9", 105],
  [KC_SC + 98]:  ["0", "Numpad0", 96],
  [KC_SC + 99]:  [".", "NumpadDecimal", 110],
  // Modifiers — wire modifier keycodes live at 0x400000E0+, NOT 0x40000049+
  // (0x40000049-0x4000004E are Insert/Home/PageUp/End/PageDown).
  [KC_SC + 224]: ["Control", "ControlLeft", 17],
  [KC_SC + 225]: ["Shift", "ShiftLeft", 16],
  [KC_SC + 226]: ["Alt", "AltLeft", 18],
  [KC_SC + 227]: ["Meta", "MetaLeft", 91],
  [KC_SC + 228]: ["Control", "ControlRight", 17],
  [KC_SC + 229]: ["Shift", "ShiftRight", 16],
  [KC_SC + 230]: ["Alt", "AltRight", 18],
  [KC_SC + 231]: ["Meta", "MetaRight", 91],
};

function keycodeToKey(keycode: number): string {
  if (keycode >= 32 && keycode <= 126 && !SPECIAL_KEYS[keycode]) {
    return String.fromCharCode(keycode);
  }
  return SPECIAL_KEYS[keycode]?.[0] ?? `Unknown(${keycode})`;
}

// Wire slot 3 carries the resolved logical codepoint (layout + modifiers
// applied — "A" under Shift, "@" for Shift+2, "é" on AZERTY). This is what
// DOM `key` (and text insertion) must report; the keycode itself stays
// unshifted. 0 means a named key — and old shims leave garbage here, so the
// fallback applies to anything that isn't a valid scalar.
function domKey(keycode: number, logicalCp: number): string {
  if (logicalCp >= 0x20 && logicalCp <= 0x10ffff && !(logicalCp >= 0xd800 && logicalCp <= 0xdfff)) {
    return String.fromCodePoint(logicalCp);
  }
  return keycodeToKey(keycode);
}

function keycodeToCode(keycode: number): string {
  // Letters: wire codes are lowercase ASCII, DOM code is uppercase KeyX
  if (keycode >= 65 && keycode <= 90) return `Key${String.fromCharCode(keycode)}`;
  if (keycode >= 97 && keycode <= 122) return `Key${String.fromCharCode(keycode - 32)}`;
  if (keycode >= 48 && keycode <= 57) return `Digit${String.fromCharCode(keycode)}`;
  return SPECIAL_KEYS[keycode]?.[1] ?? keycodeToKey(keycode);
}

// Map wire keycodes to DOM keyCode values so the engine's KEY constants work.
function keycodeToDomCode(keycode: number): number {
  if (keycode >= 97 && keycode <= 122) return keycode - 32; // lowercase → uppercase
  if (keycode >= 32 && keycode <= 126 && !SPECIAL_KEYS[keycode]) return keycode;
  return SPECIAL_KEYS[keycode]?.[2] ?? keycode;
}
