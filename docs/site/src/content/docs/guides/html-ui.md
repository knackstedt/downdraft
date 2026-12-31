---
title: HTML UI
description: Worker-rasterized HTML/CSS UI with the html-ui module — panels, input, the widget kit, and the three UI tiers
---

DownDraft has no browser DOM. App UI is authored as HTML/CSS and rasterized
by **Blitz** (a native HTML/CSS layout + paint engine, exposed through the
`downdraft_blitz_osr` cdylib) into GPU textures composited over the render
surface. You write markup and CSS; the engine handles layout, paint, input
dispatch, and texture upload — no canvas drawing, no DOM shims.

There are three UI tiers; pick per surface:

| Tier | Module | Engine | Use for |
|---|---|---|---|
| **html-ui** | `@downdraft/engine/modules/html-ui` | Blitz, rasterized in a UI worker | Canonical app UI — HUDs, menus, HUD panels, whole desktop-app UIs |
| **native-osr** | `@downdraft/engine/modules/native-osr` | Blitz (same rasterizer) | **World-space** HTML panels — billboards and in-scene surfaces composited by `WorldSpaceUIPass` |
| **webui** | `@downdraft/engine/modules/webui` | Real browser engine (CEF / WPE) | Heavyweight embeds needing a real DOM/JS/web-API surface — docs viewers, web content, complex JS widgets |

html-ui is the default choice: it is fast, input is hit-tested exactly, and
it idles at zero cost under damage-driven rendering. Reach for webui only
when Blitz's HTML/CSS subset genuinely can't express the content — it
carries a full browser process cost per view.

## Mounting the module

```ts
import { createHtmlUi } from "@downdraft/engine/modules/html-ui";

export const appModule: AppModule = {
  renderer: (surface) => new AppRenderer(surface, { mode: "2d", damageOnly: true }),
  onReady(ctx) {
    ctx.renderer.useRendererModule?.(createHtmlUi({
      build(ui) {
        const panel = ui.mount(markup, {
          id: "app",
          rect: { x: 0, y: 0, w: 1, h: 1 },
          fit: true,
        });
        // ...
      },
    }));
  },
};
```

`createHtmlUi` is a renderer module — inside `build(ui)` you mount panels
and wire behavior; the module owns the UI worker, input routing, the
compositor, and (importantly) the damage integration: panel repaints call
`ctx.requestFrame()`, so a `damageOnly` renderer wakes exactly when UI
content changes.

Options: `nav` (controller/keyboard navigation, default on), `gpuUpload`
(worker rasterizes straight into panel textures over the shared GPU device,
default true on native), `zoomKeys` (Ctrl+=/Ctrl+-/Ctrl+0 app zoom),
`provideToken` (whether the context is injectable via `HtmlUiTok`).

## Panels

`ui.mount(markup, spec)` creates one document-per-panel:

- `rect` — screen-space rect in backing-buffer px.
- **`fit: true`** — the fullscreen case: the rect always covers the surface
  and zoom tracks the live display scale factor. The quad follows resizes
  immediately; the re-layout (the expensive half) is trailing-edge
  debounced (`fit: { debounceMs }`). Use this for any app-covering UI —
  hand-rolling resize math gets fractional-scale monitors wrong.
- `scale` — raster supersample factor (default 2 — crisper text; use 1 for
  native-res hard edges).
- `zoom` — UI zoom: the doc lays out at `rect/zoom` CSS px, rendering
  `zoom`× larger.
- `docH`/`docW` + `setSrcRect` — layout the doc taller/wider than its
  display rect, then scroll by moving the texture sub-region: **scrolling
  without repainting**. Pair with the `onWheel` spec hook (return true to
  consume before the doc scrolls internally). Texture windows are
  texel-snapped by default because an unsnapped fractional `srcRect` is
  linearly resampled, which can make small text look structurally corrupted
  rather than merely blurry. Use `setSrcRect(src, { snap: "y" })` to keep
  x continuous (or `snap: "x"` to keep y continuous), or
  `{ fractional: true }` / `{ snap: false }` when smooth subpixel sampling
  is intentional on both axes.
- `maxFps` — raster-rate cap for animating docs; static docs repaint on
  demand regardless.
- `interactive: false` — overlay/HUD layers that must not eat clicks.
- `z` — paint order.

The raster pipeline is per-panel: documents live in a dedicated **UI
worker** (never blocking the render thread on layout/paint), frames come
back as dirty rects, and only changed texture regions upload. `:hover`,
`:active`, focus, and text-input carets are all real — computed inside the
doc, not simulated app-side.

## Authoring markup

Plain HTML strings work; for structured authoring use the JSX runtime —
there is no vdom diffing, `renderHtml` just serializes:

```tsx
/** @jsxImportSource @downdraft/engine/modules/html-ui */
import { kitStyleTag } from "@downdraft/engine/libraries/html-ui-kit";

function Hud({ fps }: { fps: number }) {
  return (
    <html>
      <head>{kitStyleTag()}</head>
      <body>
        <div class="dd-panel">
          <span data-id="fps">{fps} fps</span>
          <button data-action="pause">Pause</button>
        </div>
      </body>
    </html>
  );
}
```

Interactivity is declarative: `data-action` attributes drive the event
channel (`on*` props are rejected — there is no DOM). Subscribe globally or
per panel:

```ts
ui.onAction("pause", (data, ev) => togglePause());
```

## Updating: mutator ops, not re-parse

Re-mounting or `setHtml` reparses the document — fine for screen
transitions, wrong for per-tick HUD updates. The handle's **mutator ops**
update selector-scoped nodes in one backend pass with a single relayout:

```ts
panel.setText("[data-id='fps']", String(fps));   // string targets are CSS selectors
panel.setAttr("[data-id='health']", "data-value", String(hp));
panel.setStyle("[data-id='bar']", "width", `${pct}%`);
panel.mutate([                                         // batched — one relayout
  { op: "text", sel: "[data-id='fps']", text: "60" },
  { op: "style", sel: "[data-id='bar']", prop: "width", value: "62%" },
]);
panel.setInnerHtml("[data-id='list']", rowsHtml);
panel.trimChildren("[data-id='log']", 200);            // ring-buffer a scrolling log
```

`data-id` attributes are the conventional targeting scheme (the kit emits
them); any valid selector works, and numeric node handles from
`queryAll`/`navSnapshot` skip selector matching entirely.

Other handle verbs: `setRect`/`setZ`/`setInteractive` (compositor state —
no repaint), `setSrcRect` (repaint-free, texel-aligned-by-default scrolling),
`scrollIntoView`/
`scrollTo`, `focus`, `click`/`sendKey`/`sendPointer` (synthetic input),
`getRect`/`queryAll`/`watchRects` + `trackedRect` (layout readback),
`navSnapshot` (controller-nav enumeration). See the `UiPanelHandle` type
for the full surface.

## Input

Input routing is automatic: the host subscribes to the renderer's
priority-ordered input bus, hit-tests panels in buffer px, converts coords
into doc CSS px (zoom-aware), and dispatches real DOM events inside the
document. Text fields type, buttons press, scrollports wheel-scroll.

Two app-facing integration points:

```ts
import { isPointerOverUI } from "@downdraft/engine/modules/html-ui";

// Gate world input — a click on a panel must not also act in the world:
if (!isPointerOverUI(e.clientX, e.clientY)) { /* world click */ }
```

`isPointerOverUI` ORs across every mounted html-ui context (app UI +
overlays). Controller/keyboard navigation comes from the built-in
`UiNavRouter` — every panel is auto-attached, the topmost captures input,
editable nodes open the on-screen keyboard — unless `nav: false`.

## The widget kit

`@downdraft/engine/libraries/html-ui-kit` provides the standard widget
set — buttons, toggles, sliders, dropdowns, tabs, trees, tables, toasts,
number fields, menu bars — as markup generators plus a behavior binder:

```ts
import { bindKit, menuBar, kitStyleTag } from "@downdraft/engine/libraries/html-ui-kit";

const binding = bindKit(panel, {
  onChange: (id, kind, value) => { /* toggles, sliders, inputs, selects */ },
  onAction: (verb, data, ev) => { /* button presses, menu picks */ },
});
```

`kitStyleTag()` injects the kit CSS — include it in the document head.
`menuBar({ model })` renders an `AppMenuModel` as an in-window menu strip —
the Linux fallback for `downdraft.setMenu` (see
[Desktop Applications](/guides/desktop-apps/)).

## Store binding and zoom

`ui.bind(store, selector, apply)` wires a zustand-style store slice to
panel mutations — the apply runs on every relevant state change:

```ts
ui.bind(useAppStore, (s) => s.fps, (fps) => panel.setText("[data-id='fps']", String(fps)));
```

`zoomKeys: true` gives browser-style Ctrl+=/Ctrl+-/Ctrl+0 zoom across all
panels; `ui.setUiZoom(z)` does it programmatically. `fit` panels re-lay-out
at the new effective scale — real "zoom the app" behavior.

## The heavyweight tier: webui

`createWebUi` (`@downdraft/engine/modules/webui`) mounts real web-engine
views (CEF on desktop, WPE on linux/android embedded) as screen-space
panels composited through the same path, with the same input routing:

```ts
import { createWebUi } from "@downdraft/engine/modules/webui";

ctx.renderer.useRendererModule?.(createWebUi({
  async build(ui) {
    if (!ui.available) return;             // no backend staged — stay a no-op
    const view = await ui.mount({
      rect: { x: 40, y: 40, w: 900, h: 600 },
      url: "https://example.com/docs",
    });
    view?.eval("1 + 1");
    view?.postMessage({ kind: "highlight", id: "intro" });
  },
}));
```

The view handle covers `loadURL`/`setContent`/`navigate`, `eval`,
`postMessage`/`onMessage` bridging, `setRect`, `setZoom`, and crash
recovery. When no backend is staged (or the backend resolves to `none`),
`mount` returns null — gate on `ui.available`/`ui.backend`. Backend
selection precedence: `createWebUi({ backend })` → the `--webui` CLI flag →
`DD_WEBUI_BACKEND` → `webui.backend` in `downdraft.config.json` → platform
default (cef on desktop, wpe on android). The CLI and config values are
forwarded through the environment by the dev shell. The backend binaries
must also be staged at packaging time (`draft release --webui`). Use webui
for the rare surface that needs real web APIs — every Blitz panel you can
use instead is process-memory and raster cost you don't pay.

## World-space UI: native-osr

`@downdraft/engine/modules/native-osr` composites Blitz panels **into the
3D scene** — billboards, control panels on in-world surfaces — via
`NativeOSRManager` + `WorldSpaceUIPass`, with input routed through raycasts
(`OSRInputRouter`). It shares the Blitz rasterizer with html-ui but is a
separate integration: use it when UI lives in the world rather than on the
screen.
