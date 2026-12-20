# dui-kit — component kit + acceptance demo for the retained UI engine

`cd dev/apps/dui-kit && draft dev`

This app is the showcase and acceptance target for the retained-node UI
engine described in `docs/adr/0004-retained-ui.md` ("dui"): a full
component kit written against the target API — JSX + signals + `on*`
callbacks + typed styles + animation descriptors — **running today through
a preview shim** that compiles the same code onto `modules/html-ui`
(Blitz).

## Layout

```
src/dui/        the authoring facade — this is the API contract
  types.ts      typed style/event/animation surface (engine-consumable)
  signals.ts    signal/computed/effect fine-grained reactivity
  runtime.ts    vnode model + <Show>/<For> control regions
  jsx-runtime.ts  jsx factory (per-file pragma: /** @jsxImportSource … */)
  anim.ts       tween/spring/keyframes descriptors + presets
  preview.ts    compiler + bindings + event dispatch over modules/html-ui

src/kit/        the component kit (theme, buttons, controls, inputs,
                sliders, progress, pickers, overlays, accordion, lists)

src/gallery.tsx sidebar-paged demo of every component + a motion playground
```

## What the preview maps (and what it can't)

| Target API | Preview (Blitz) |
|---|---|
| `transition` on style variants | CSS transitions — real |
| keyframe `animate` (incl. accessor-retriggered) | `@keyframes` + class swap — real |
| `spring()` | springSoft/springSnappy cubic-beziers — approximate |
| `enter` animations | play on insert — real |
| `exit` animations | not previewable — components emulate with a closing phase + timeout |
| fine-grained bindings | innerHTML region / attr / class mutation ops — same semantics, Blitz's reparse cost |
| `on*` callbacks | `data-h` + per-panel `onEvent` dispatch (drag capture routed) |
| compositor layers / `will-change` | n/a — engine-only |

Because the preview routes signals through DOM mutation ops, this app is
also a built-in baseline: the same gallery on `backend:"dui"` should show
flatline memory and no markup reparse.

## Known preview seams

- `<style>` hot-reload inside mounted docs: new classes emitted by lazily
  compiled regions rely on the stylesheet node being re-rendered — if a
  lazily-shown region looks unstyled, that's the seam.
- `For` re-renders whole regions (no keyed reconciliation yet) and
  `scroll` containers use native doc scrolling.
- Fonts resolve to the OSR doc's registered set (DejaVu today).
