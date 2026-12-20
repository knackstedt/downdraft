# ADR 0004: Retained-node UI engine ("dui") — replacement for the Blitz app-UI tier

Status: Proposed

## Context

`modules/html-ui` rasterizes one Blitz `HtmlDocument` per panel inside a UI
worker. The architecture (worker raster → SAB/GPU-direct → `PanelBlitPass`
quads) is sound, but the document substrate carries browser costs without
browser capability:

- **Memory**: every panel pays for html5ever parse state, a real DOM, Stylo
  style contexts + computed styles, a taffy tree, and parley layouts —
  kilobytes per node, per doc. The codebase already shows the cost:
  `dd_osr_trim_memory` (innerHTML churn ratchets the glibc arena),
  `dd_osr_memory_stats`, `resolve_pending_damage` (stale-NodeId panics after
  mutation), `restore_collapsed_borders`.
- **Raster**: `paint_scene` rebuilds the full vello_cpu scene every dirty
  frame, then `diff_rect` byte-compares the entire frame against the previous
  one to find a dirty rect — O(scene) raster plus O(pixels) diffing.
- **Authoring**: JSX serializes to a markup *string* that Rust re-parses;
  hot updates go through selector-scoped DOM mutation ops. `on*` props are
  rejected — events arrive only via `data-action` clicks.
- **Animation**: no compositor model — every animated property change is a
  DOM write + full re-raster.

The `webui` tier (CEF/WPE) already covers the rare view that genuinely needs
a browser. The gap is the 95% case: app-authored widget UI that wants ~Chrome
raster quality at a fraction of Blitz's cost.

## Decision

Build **`dui`**: a retained-node UI engine replacing the Blitz document —
not the surrounding architecture — behind the same panel/compositor
protocol. A custom instanced **wgpu quad painter** replaces vello scene
rasterization. `modules/dui` ships in parallel; `modules/html-ui` remains
for markup-shaped content until deprecation, and `webui` remains the
real-browser escape hatch.

### Architecture

```
app .tsx ──signals──▶ op encoder ──SAB cmd buffer──▶ dd_dui_apply_ops (ui worker)
                                                          │
                                    node slab → taffy layout → parley text
                                                          │
                                    primitive stream → wgpu instanced pipelines
                                                          │
                                              panel texture (borrowed, GPU-direct)
                                                          │
                                    PanelBlitPass + per-layer transform/modulate
```

- **TS layer**: Solid-style fine-grained reactivity. JSX compiles to element
  *ops* (create/set-style/set-text/insert/remove/set-handler) over a binary
  SAB command buffer — no markup, no re-parse, no vdom diff. `on*` props are
  real callbacks via a handler-id registry.
- **Rust retained tree**: node slab (kind + packed style struct + taffy node
  + handler mask + animation list ≈ 200–400 B/node). No DOM, no Stylo, no
  cascade — ~10 inherited text props resolve by parent-walk.
- **Layout**: `taffy` (already a transitive dep) — flex/grid/block, gap,
  aspect-ratio, min/max, incremental dirty propagation.
- **Text**: `parley` + `fontique` (real system fonts + `ui://` registered),
  `glifo` FreeType masks → shared glyph atlas. `PlainEditor` for inputs.
  `rustybuzz` is the upgrade path for complex-script parity.
- **Painter**: instanced pipelines in the UI worker, rendering directly into
  the borrowed panel texture:
  - `box` — SDF rounded-rect: per-corner radii, per-side borders, solid/
    gradient fills, pixel-perfect AA at any dpr (GPUI-style).
  - `glyph` — atlas quads (R8 masks shared across panels, ¼-px subpixel
    quantization).
  - `image` — atlas/textured quads w/ inline rounded-clip; SVG/icons rastered
    once via vello_cpu into the atlas (vector becomes a cache fill).
  - `shadow` — analytic SDF+erf for small blurs; separable gaussian 9-slice
    for large/inset (phase 2).
  - `clip` — per-instance rounded-rect clip tested in-shader; scissor for the
    axis-aligned fast path.
- **Damage**: computed from style/layout/animation flags — the per-frame
  byte-diff is eliminated.
- **Animation**: worker-side engine — `animate(node, prop,
  tween|spring|keyframes)` ops stored on nodes and stepped on the worker
  clock (zero TS traffic per frame). Transitions auto-start on style diffs.
  Nodes animating transform/opacity (or `will-change`) become texture
  **layers** composited by an extended `PanelBlitPass` — browser-compositor
  model: compositor-class animations never re-raster.
- **Events**: hit-test in Rust (taffy rects + radius containment + z-order +
  `pointer-events`); wheel → nearest scroll container with worker-side smooth
  scroll; pointer capture; focus chain; text hits → caret index via parley.
  Flat event records stream back to TS; `data-action`/`onAction` kept for
  compat.

### Crate / module layout

```
libraries/dui/native/src/   # cdylib downdraft-dui — dd_dui_* ABI
  lib.rs tree.rs style.rs layout.rs text.rs anim.rs events.rs
  paint/{mod,box_pipeline,glyph,image,shadow,clip,atlas}.rs
libraries/dui/src/          # TS: ops.ts signals.ts jsx-runtime.ts doc.ts events.ts
modules/dui/                # createDui() — mirrors createHtmlUi mount API
```

Host side (`host.ts`, `composite.ts`, texBind, zoom, nav router) is reused
wholesale — `DuiDoc` sits behind the same `UiToWorker`/`WorkerToUi`
envelope extended with an `ops` message.

## Phase 1 — spike

Prove the hard part: a retained tree laid out by taffy, painted by the
instanced wgpu painter, **inside the UI worker**, into a borrowed panel
texture.

1. `libraries/dui/native` cdylib: `dd_dui_init/resize/destroy/apply_ops/
   poll_events/paint` + the `dd_osr_*`-style SAB frame channel as the
   raster fallback. Node slab + op decoder + taffy bridge. A hardcoded
   fixture tree exercises the op path.
2. Painter v0 in the worker: `box` pipeline (radii, borders, solid fills)
   + `glyph` pipeline (parley layout → glifo masks → atlas). One image
   path. Axis-aligned scissor clips.
3. **The one real unknown**: can the shared-device view (`borrowGpuTexture`
   + attached `GpuDeviceHandle`) create pipelines and submit render passes,
   or only `writeTexture`? Verify first. Fallback: worker renders to an
   owned texture and blits — still zero SAB pixels; last resort is SAB.
4. Minimal TS: ops encoder + `mount()` that sends a static fixture — no
   signals/JSX yet (phase 2).
5. `dev/apps/dui-kit` exists now as the **acceptance target**: a full component
   kit + gallery authored against the final API (signals, `on*`, `animate`,
   `transition`, enter/exit), running today through a preview shim over
   html-ui (CSS transitions/animations stand in for the real pipeline).
   Phase 1 is done when its fixture panel renders through the quad painter.

Exit criteria: fixture panel renders via wgpu render pass in-worker (or
documented fallback); box + text at 4k nodes in <4 ms/frame including
layout; RSS of the doc < a comparable Blitz doc's by ≥5×; events round-
trip through `poll_events`.

## Phase map

| Phase | Scope |
|---|---|
| 2 | TS runtime: ops encoder, signals, `jsx-runtime`, `For`/`Show`, handler dispatch; per-side borders, gradients, shadows-analytic, rounded clips, focus chain, scroll containers |
| 3 | Events complete (drag capture, wheel chaining, keyboard), `PlainEditor` inputs, caret, clipboard, images/SVG atlas fill |
| 4 | Animation engine + transitions-on-diff + compositor layers (`PanelBlitPass` affine + layer list); springs/keyframes |
| 5 | Parity sweep (zoom, nav router, controller nav, IME), `backend:"dui"` panel flag, migration docs; Blitz → markup-only tier |

## API contract (what `dev/apps/dui-kit` already exercises)

```tsx
const theme = signal(themes.dark);

<Scroll style={{ padding: 16 }}>
  <Button kind="accent" onPress={() => open.set(true)}>Open</Button>
  <Switch checked={enabled} onChange={enabled.set} />
  <Show when={open}><Modal onClose={...}/></Show>
  <For each={items}>{(t) => <Row>{t.name}</Row>}</For>
</Scroll>
```

- `signal`/`computed`/`effect`; function children and function style/attr
  values bind fine-grained.
- `style` — typed CSS subset incl. `hover`/`pressed`/`focused`/`disabled`/
  `checked`/`open` variants and `transition`.
- `animate` — `keyframes`/`tween`/`spring` descriptors; `enter`/`exit` on
  elements inside `Show`.
- `onClick`/`onPress`/`onPointerDown|Move|Up`/`onInput`/`onChange`/
  `onKeyDown|Up`/`onFocus`/`onBlur`/`onScroll`/`onContextMenu`.

## Risks / open questions

- Worker render-pass support on the shared device — verified first in the
  spike (fallbacks noted above).
- Painter feature matrix (per-side borders + radii corner splits, real
  gaussian shadows, backdrop blur) is bounded but real work — deferred
  items live behind the markup-tier fallback.
- No cascade/selectors/tables — theming is TS-side composition. Markup-
  shaped content stays on Blitz/webui.
- Complex-script shaping is swash-grade until rustybuzz; color emoji (COLR)
  and full IME preedit are follow-ups.
- wasm/browser host needs a second painter validation (WebGPU path).

## Alternatives considered

- **Skia (`skia-safe`)**: literal Chrome raster incl. filters — rejected:
  massive binary dep, immature wgpu interop, C++ build weight, poor wasm
  story (CEF already exists for literal-Chrome cases).
- **vello GPU scenes**: full vector fidelity, less custom shader work —
  rejected as primary: whole-scene rebuild per frame, heavier transient
  memory; retained as the atlas fill for vector assets.
- **vello_cpu + leaner display list**: removes DOM/Stylo cost but raster
  stays Blitz-class — insufficient.
- **Optimize Blitz in place** (damage-driven raster, vello_gpu, kill
  innerHTML churn): ~20% of the effort for ~40% of the win, keeps the
  DOM/Stylo memory floor — rejected as the end state, acceptable as a
  maintenance path while dui lands.
- **Existing Rust GUIs** (floem/vizia/xilem/egui): own widget/event models,
  no TS authoring story, same FFI protocol work anyway — rejected.
