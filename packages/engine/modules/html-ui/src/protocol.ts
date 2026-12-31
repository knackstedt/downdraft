// ============================================================================
// protocol.ts — message contract between the html-ui host (main thread) and
// the doc backend (ui worker, or in-process fallback). All panel-local
// coordinates are CSS px; the backend multiplies by the doc's scale.
// ============================================================================

import type { AccessKitTreeUpdateJson, OsrDomEvent } from "@downdraft/engine/libraries/blitz-ui/native-osr-ffi";

export type DocMutation =
  | { op: "text"; node?: number; sel?: string; text: string }
  | { op: "attr"; node?: number; sel?: string; name: string; value: string }
  | { op: "rattr"; node?: number; sel?: string; name: string }
  | { op: "style"; node?: number; sel?: string; prop: string; value: string }
  | { op: "innerHtml"; node?: number; sel?: string; html: string }
  /** Append parsed HTML as the node's last children — `innerHTML +=`
   *  semantics; existing children survive. Requires a cdylib with
   *  dd_osr_append_html — check the `ready` message's caps first. */
  | { op: "appendHtml"; node?: number; sel?: string; html: string }
  /** Drop all but the last `keep` children — bounds streaming lists
   *  (console logs) without an innerHTML rebuild. Same caps caveat. */
  | { op: "trimChildren"; node?: number; sel?: string; keep: number }
  | { op: "focus"; node?: number; sel?: string }
  | { op: "scrollIntoView"; node?: number; sel?: string; smooth?: boolean; vertical?: "start" | "center" | "end" | "nearest"; horizontal?: "start" | "center" | "end" | "nearest" }
  /** Absolute scroll offsets on a scroll container — reaches nested
   *  scrollports (scrollIntoView only moves the root viewport). */
  | { op: "scrollTo"; node?: number; sel?: string; x: number; y: number; smooth?: boolean }
  /** Synthetic click at the node's rect center — drives the real
   *  pointer/click event pipeline (data-action handlers included). */
  | { op: "click"; node?: number; sel?: string };

export type DocInputMsg =
  | { kind: "move"; x: number; y: number; mods?: string[] }
  | { kind: "down"; x: number; y: number; button?: "left" | "middle" | "right"; mods?: string[] }
  | { kind: "up"; x: number; y: number; button?: "left" | "middle" | "right"; mods?: string[] }
  | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number; mods?: string[] }
  | { kind: "key"; down: boolean; key: string; code?: string; text?: string; mods?: string[] }
  /** Committed text input — IME commit or platform textinput for printable keys. */
  | { kind: "imeCommit"; text: string }
  /** Marked/preedit composition text. Cursor positions are UTF-8 byte offsets
   *  into `text`; omitted/null hides the composition cursor. Empty clears. */
  | { kind: "imePreedit"; text: string; cursorStart?: number | null; cursorEnd?: number | null }
  /** Text input was disabled — clear any composition in the focused editable. */
  | { kind: "imeDisabled" };

/** Pointer subset of DocInputMsg — what UiPanelHandle.sendPointer accepts. */
export type UiPointerMsg = Extract<DocInputMsg, { kind: "move" | "down" | "up" | "wheel" }>;

/** One focusable node's nav metadata (navSnapshot reply). */
export interface NavNodeInfo {
  node: number;
  /** Panel-local CSS px; null = not laid out / display:none. */
  rect: { x: number; y: number; w: number; h: number } | null;
  /** Enclosing `data-nav-zone` value, or null. */
  zone: string | null;
  disabled: boolean;
  /** True for <input>/<textarea> (drives OSK / typing behavior). */
  editable: boolean;
}

/** Host → backend */
export type UiToWorker =
  | { type: "create"; id: string; cssW: number; cssH: number; scale: number; html: string; maxFps?: number; smoothWheel?: boolean }
  | { type: "fps"; id: string; maxFps: number }
  | { type: "setHtml"; id: string; html: string }
  | { type: "resize"; id: string; cssW: number; cssH: number; scale: number }
  | { type: "destroy"; id: string }
  | { type: "input"; id: string; msg: DocInputMsg }
  | { type: "mutate"; id: string; ops: DocMutation[] }
  | { type: "resource"; url: string; bytes: ArrayBuffer }
  | { type: "getAttr"; reqId: number; id: string; sel?: string; node?: number; name: string }
  | { type: "getRect"; reqId: number; id: string; sel?: string; node?: number }
  /** Selector → all matching node handles (for spatial nav enumeration). */
  | { type: "queryAll"; reqId: number; id: string; sel: string }
  /** Batched rect lookup — one roundtrip for a node set. */
  | { type: "getRects"; reqId: number; id: string; nodes: number[] }
  /** Currently-focused node handle (0 = none). */
  | { type: "getFocused"; reqId: number; id: string }
  /** One-shot nav snapshot: for every node matching `sel`, return rect,
   *  enclosing data-nav-zone id, disabled and editable state. */
  | { type: "navSnapshot"; reqId: number; id: string; sel: string }
  /** Host detected a torn SAB frame read — re-emit the current pixels. */
  | { type: "refresh"; id: string }
  /** Watch selector rects: after every emitted frame the backend measures
   *  each selector's first match and streams changes via "watched" —
   *  screen-side consumers (overlays composited above the panel) track the
   *  doc lockstep instead of polling getRect with a roundtrip of lag. */
  | { type: "watchRects"; id: string; sels: string[] }
  /** Enable/disable AccessKit tree extraction in the backend. Extraction is
   *  opt-in because it serializes the semantic tree; native hosts enable it
   *  only while the platform adapter is active (an AT-SPI client is present,
   *  or UIA/NSAccessibility queries activate the adapter) and disable it
   *  again on deactivation where the platform reports it. */
  | { type: "accessibility"; enabled: boolean }
  /** Attach the engine ProfilingSAB — the worker claims a metrics slot so the
   *  devtools perf tab can see it. Best-effort; ignored when profiling is off. */
  | { type: "profilingAttach"; sab: SharedArrayBuffer; workerTag: string; layout?: { maxSlots: number; iopsRingCap: number; warningRingCap: number; stringTableCap: number } }
  /**
   * Attach to the host's shared wgpu device (native only). `gpu` is the
   * GpuDeviceHandle from the host's GpuShareBroker — declared structurally
   * here because platform-native is an optional peer. Once attached, the
   * worker uploads panel frames straight into bound textures via
   * queue.writeTexture instead of emitting pixels/SAB headers.
   */
  | { type: "gpuAttach"; gpu: { devicePtr: number | bigint; instancePtr: number | bigint; queuePtr: number | bigint; generation: number }; cells: SharedArrayBuffer }
  /** Detach the shared-device view — sent before the host terminates the
   *  worker so the broker's retire() doesn't stall on a stuck attach count. */
  | { type: "gpuDetach" }
  /**
   * Bind a doc's upload target. `texPtr` is a worker-owned alias cloned by
   * the host from the panel texture: it shares the same GPU storage but has
   * an independently owned shim handle. `bind` is a monotonically increasing
   * correlation token because raw handle values can be reused after a worker
   * frees an alias. The worker queue.writeTextures dirty rects into it and
   * destroys the alias when the binding drops. Sent at mount, again after
   * every resize (rebind), and never on the SAB fallback path.
   */
  | { type: "texBind"; id: string; texPtr: number | bigint; bind: number; w: number; h: number; format: string };

/** Backend → host */
export type WorkerToUi =
  | { type: "ready"; caps?: { incrementalDom?: boolean; caretRect?: boolean; accessibility?: boolean; ime?: boolean } }
  /**
   * A frame is ready. Three shapes:
   *  - pixel-carrying (`pixels` present): `w*h*4` tightly-packed RGBA bytes to
   *    upload at (x, y). Used when no SharedArrayBuffer channel is bound.
   *  - SAB (`seq` present): the backend wrote the dirty rect into the bound
   *    buffer at `stride`-aligned rows — the host reads pixels itself.
   *  - GPU-direct (`gpu: true`): the worker already queue.writeTextured the
   *    dirty rect into the bound panel texture — stats/bookkeeping only.
   */
  | { type: "frame"; id: string; x: number; y: number; w: number; h: number; pw: number; ph: number; pixels?: ArrayBuffer; seq?: number; stride?: number; gpu?: boolean; texPtr?: number | bigint; bind?: number;
      /** Caret rect of the focused editable in doc CSS px (same space as
       *  node rects / event coords) — present on every emitted frame when
       *  the cdylib supports it; absent/zero when nothing editable has
       *  focus. The host draws an animated caret overlay from this. */
      caret?: { x: number; y: number; w: number; h: number } }
  /** Caret geometry changed without a rasterized frame. Caret-only movement
   *  (arrow/word navigation in an input whose native caret is transparent)
   *  produces no pixel damage, so frames alone can't track it. Doc CSS px;
   *  null means no editable caret is active. */
  | { type: "caret"; id: string; caret: { x: number; y: number; w: number; h: number } | null }
  /** Bind/rebind the per-doc SAB frame staging buffer. Always emitted on
   *  (re)bind so the host's copy stays current — `gpuFallback: true` marks
   *  the "worker dropped GPU-direct" emits where the host must also resume
   *  its own uploads; plain binds are informational (GPU mode unaffected). */
  | { type: "bind"; id: string; buf: SharedArrayBuffer; gpuFallback?: boolean }
  /** Result of a gpuAttach attempt — ok:false keeps the SAB path. */
  | { type: "gpuReady"; ok: boolean }
  /** Ack of gpuDetach — the host may now terminate the worker. */
  | { type: "gpuDetached" }
  /**
   * The worker destroyed its owned alias `texPtr` — sent when a texBind
   * replaces the previous target, a bind is rejected, or a doc is destroyed.
   * This is host bookkeeping for bind retry/suppression; the host texture's
   * lifetime no longer depends on it because workers never borrow host-owned
   * texture handles.
   */
  | { type: "texAck"; id: string; texPtr: number | bigint; bind: number }
  | { type: "events"; id: string; events: OsrDomEvent[] }
  /** Full serialized AccessKit tree for one document. The backend sends full
   *  snapshots (not incremental diffs); the host bridge grafts them into the
   *  window tree and lets the platform adapter/consumer compute deltas. */
  | { type: "a11y"; id: string; tree: AccessKitTreeUpdateJson }
  /** Streamed rects for watchRects selectors — emitted right after a frame
   *  so positions always describe the raster just presented. Doc CSS px;
   *  null = no match (also "not present" for presence watches). */
  | { type: "watched"; id: string; rects: Record<string, { x: number; y: number; w: number; h: number } | null> }
  | { type: "attr"; reqId: number; value: string | null }
  | { type: "rect"; reqId: number; rect: { x: number; y: number; w: number; h: number } | null }
  | { type: "nodes"; reqId: number; nodes: number[] }
  | { type: "rects"; reqId: number; rects: ({ x: number; y: number; w: number; h: number } | null)[] }
  | { type: "focused"; reqId: number; node: number }
  | { type: "navNodes"; reqId: number; nodes: NavNodeInfo[] }
  | { type: "stats"; id: string; frames: number; resolveMs: number; paintMs: number; diffMs: number; bytes: number }
  | { type: "error"; id?: string; message: string };
