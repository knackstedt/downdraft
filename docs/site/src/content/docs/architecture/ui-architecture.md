---
title: UI Architecture
description: The tiered UI stack — html-ui (Blitz), webui (CEF/WPE), compositing, and input routing
---

There is no browser in the native runtime and no DOM. UI is built from three composable tiers, all of which end up as **GPU textures composited by `AppRenderer`** in the end-of-frame surface pass:

| Tier | Backing | Use for |
|---|---|---|
| **html-ui** | Blitz (lightweight HTML/CSS engine) rasterized in workers | app UI — HUDs, menus, panels, devtools chrome |
| **webui** | CEF (desktop) or WPE (Android/WebKit) — heavyweight browser embed | full web content: complex documents, web apps, anything Blitz can't render |
| **custom GPU** | app/module render passes | cursors, world-space UI, splash, bespoke overlays |

## html-ui (`@downdraft/engine/modules/html-ui`)

The primary app-UI stack. Apps mount it with `renderer.useRendererModule(createHtmlUi({ build(ui) { ... } }))`.

### Structure

```
main thread                          ui worker(s)
───────────                          ───────────
HtmlUiHost ── protocol msgs ──►      DocBackend (worker or local fallback)
  │ panel textures ◄── dirty-rect uploads / direct writeTexture ──┘
  │ PanelBlitPass (composite.ts)
  └► AppRenderer end-of-frame surface pass
```

- **`HtmlUiHost`** (`host.ts`) — main-thread owner: doc backend lifecycle, per-panel GPU textures, dirty-rect uploads, event dispatch, input routing. Compositing is done by `PanelBlitPass` through the exposed compositor.
- **Doc backend** (`doc-backend.ts`) — each panel is a Blitz document laid out and rasterized in a worker; a local in-thread fallback exists for environments without worker raster. Documents handle `:hover`/`:active`/focus internally and dispatch DOM-style events to `data-action` handlers.
- **Panels** (`PanelSpec`) — screen-space rects in backing-buffer pixels with paint order (`z`), supersampling (`scale`, default 2 for crisp text), UI zoom (doc laid out at `rect/zoom` CSS px), surface-fit mode, raster-rate caps, and scroll-by-`setSrcRect` texture windows (`docW`/`docH` larger than the display rect — scrolling without any doc repaint).
- **Authoring** — JSX → markup strings (`jsx-runtime.ts`); fine updates go through selector-scoped mutator ops so HUD ticks don't reparse the document. Stores bind through `ui.bind(store, selector, apply)`.

### Direct GPU upload

On native, the ui worker can attach the shared device (see [GPU in Workers](/architecture/gpu-worker-sharing/)) and `queue.writeTexture` dirty rectangles **straight into panel textures** — the pixel data never round-trips through the main thread. The host mints an owning Arc-backed alias of each panel texture for the worker, so resizing or disposing the host texture cannot dangling-reference a worker FFI call; `texBind`/`texAck` remains as bind/drop bookkeeping. The fallback path posts frames for the host to upload.

### Accessibility bridge

GPU rasterization means there is no browser DOM for the platform to inspect,
so html-ui maintains a parallel semantic tree. The OSR cdylib serializes each
Blitz document as an AccessKit `TreeUpdate` (roles, labels, state, bounds,
focus, input values, scroll metadata). `AccessibilityBridge` on the main
thread assigns every panel a stable subtree id, grafts panel subtrees beneath
one synthetic window root, and applies a scale/translation transform that maps
document CSS px — including `srcRect` texture-window scroll offsets — into
physical window coordinates. Supersample raster scale is deliberately not part
of that transform: it changes texel density, not semantic geometry.

Linux adapts that neutral boundary to AT-SPI through `accesskit_unix` in
the optional `libdowndraft_accessibility` cdylib. It is separate for the
same reason as secrets/controller: zbus/AT-SPI dependencies must never become
load-time dependencies of the core platform library. Windows UIA and macOS
NSAccessibility are different: correct integration requires subclassing the
window before its first show, so those lightweight adapters live inside the
core platform library and expose the same serialized `TreeUpdate`/polled-event
boundary. Platform callbacks run on Rust/UIA/AppKit/zbus threads, so activation
and action requests are queued and drained through FFI rather than calling JS
directly. Tree extraction is lazy: the ui worker serializes accessibility
trees only after an assistive-technology client activates the adapter. AT-SPI
deactivation turns extraction off again; UIA/NSAccessibility do not provide
an equivalent deactivation callback.

AccessKit actions are translated back into ordinary document operations where
html-ui has an equivalent: click, focus/blur, scroll into view, absolute
scroll offsets, and text-input `setValue` (the `value` attribute for
single-line inputs, text content for textareas). Actions without a faithful
implementation currently no-op, as AccessKit permits. Known fidelity gaps:
text runs do not expose per-glyph/selection geometry, CSS transforms are not
represented in node bounds, and Android accessibility is future work.

### Compositing

`PanelBlitPass` (`composite.ts`) draws panel textures inside `AppRenderer`'s end-of-frame surface pass:

- panels sample through `-srgb` views in **linear** space and the shader re-encodes on write (the swapchain is gamma-space `*8unorm`); `unorm` views pass through — the `flags.x` uniform selects, which is required on `STORAGE_BINDING` textures where wgpu rejects srgb view formats;
- blending is premultiplied-alpha;
- the compositor operates in buffer pixels — zoom/scale bookkeeping stays in the host;
- `srcUV` subrects implement repaint-free GPU scrolling; html-ui texel-snaps those windows by default because fractional linear sampling visibly degrades small text.

### Input routing

Input claims are priority-ordered on the renderer input bus:

- **devtools surface handlers at −20** — ahead of html-ui, so clicks on a devtools panel can't be claimed by an interactive app doc underneath;
- **html-ui panel routing at −10** — hit-tested in paint order, non-interactive panels (`interactive: false`) never eat input;
- app-side raw DOM listeners don't see bus-level `stopPropagation` — gates acting on raw events (click→pointer-lock, wheel→zoom, keydown→hotkeys) should consult `inputBus.wasPointerDownConsumed()` / `wasWheelConsumed()` / `wasKeyDownConsumed()`.

`createHtmlUi` also wires controller/keyboard navigation (`UiNavRouter`): every mounted panel auto-attaches, the topmost panel captures input, and confirming an editable node with a gamepad opens the on-screen keyboard. Opt out with `nav: false`.

### Text input and IME

Editable focus in an html-ui document arms the native window's text-input
mode and positions the IME candidate window at the focused element; subsequent
caret updates keep that anchor tied to the editing caret. Printable text is
insertion-shaped input, not keydown text: native keydown events handle editing
commands/navigation, while `textinput` commits insert text through Blitz's IME
commit path. This keeps ordinary characters, dead keys, Android soft-keyboard
input, and CJK composition commits on one path.

`Ime::Preedit` events carry the live marked composition and UTF-8 byte cursor
range through the native event boundary into the owning panel. Blitz stores
that as Parley compose state, so preedit is visible with the composition
underline and is excluded from the input's committed value and DOM `input`
events. A commit retires the composition even when a platform omits the usual
terminal empty preedit; blur or text-input shutdown clears any in-flight
composition. Committed text and preedit strings use an out-of-band payload
channel rather than the fixed 64-byte event record, so long Unicode input is
not truncated.

## webui — the heavyweight tier

`packages/platform-native/src/webui/` plus the `@downdraft/engine/modules/webui` module embed a real browser engine for content Blitz can't handle. One ABI, two backends:

- **`libdowndraft_webui_cef`** — desktop default (Chromium Embedded Framework);
- **`libdowndraft_webui_wpe`** — Android default (WPE WebKit).

Backend resolution order: explicit `createWebUi` backend option → `DD_WEBUI_BACKEND` env → platform default. The `dd_webui_*` FFI surface covers view lifecycle, input injection, frames, and a shared-memory frame channel using the same header contract as `dd_osr_*`. Absence is graceful: if the backend library isn't present, `mount()` returns `null` and the module is a no-op — apps can depend on webui unconditionally and degrade.

## The debug module vs. devtools UI

`@downdraft/engine/modules/debug` is the data/backend side (scene inspector, profiling bridge, worker expose, debug renderers) and renders no UI of its own. The visible devtools overlay lives in the separate `@downdraft/devtools` package and is itself an html-ui application — see [Native DevTools](/architecture/devtools/).

## Invariants and traps

- **No `document` global exists.** UI code targeting html-ui uses the module's JSX/mutation APIs, not DOM APIs.
- **Frame retention** — compositors must use `peekCurrentTexture()` to join an existing frame; unconditional `getCurrentTexture()` fabricates a frame and defeats dirty-skip rendering (see [Native Platform](/architecture/native-platform/#surface-and-frame-semantics)).
- **One `createHtmlUi` provider per renderer** — embedders like devtools reuse the app's `HtmlUiTok` context rather than mounting a second provider.
- **Backing-buffer pixels everywhere** — panel rects, hit testing, and compositing share the buffer-px space; divide by surface zoom for logical sizes, and use `fit: true` for fullscreen panels so resize math stays correct across mixed-DPI monitors.
