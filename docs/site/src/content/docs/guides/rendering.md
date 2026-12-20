---
title: Rendering
description: WebGPU render pipeline and render graph
---

DownDraft renders through WebGPU (wgpu on the native runtime) with a deferred pipeline and a Bevy-style frame graph. Use this guide when wiring an app's renderer, adding a custom render pass, or choosing how meshes and materials reach the screen. For the stage-by-stage pipeline description see [Render Pipeline](/architecture/render-pipeline/); this page is the how-to.

## Wiring a renderer

Apps receive a `RenderSurface` (a wgpu-backed native window surface — there is no DOM canvas) from the host and return a renderer from their `AppModule`:

```typescript
import { AppRenderer } from "@downdraft/engine";
import { startApp } from "@downdraft/engine/app/main";

startApp({
  renderer: (surface) => new AppRenderer(surface, {
    mode: "3d",               // "3d" (default) or "2d"
    msaaSampleCount: 4,       // 1 disables MSAA
  }),
  // ...
});
```

`AppRenderer` is the engine's stock render loop: `init()` acquires (or borrows, on native) the GPU device, configures the surface, and compiles the frame graph; `start()` begins rendering, driven by the window's redraw events. Useful config knobs:

| Option | Default | Purpose |
|---|---|---|
| `mode` | `"3d"` | `"2d"` skips camera requirements; pair with `setViewportCount(0)` + `afterFrame` for fully custom 2D rendering |
| `msaaSampleCount` | `1` | MSAA on the color target — the fix for jagged edges (see [Visual Debugging](/guides/visual-debugging/)) |
| `depthFormat` | `"depth32float"` | Depth attachment format |
| `damageOnly` | `false` | Damage-driven rendering: idle apps skip GPU work entirely (desktop apps — see the `desktop-demo` fixture) |
| `enableTelemetry` | `true` | Per-frame stats for the profiling overlay/devtools |

Custom renderers are allowed — anything satisfying the `AppRendererLike` contract (`init`/`start`/`stop`, plus optional `renderOnce()`, `getDevice()`, `useRendererModule()`, …) plugs into `startApp`.

## The deferred pipeline

The stock 3D pipeline is deferred. The opaque pass runs in one of two modes: `"gbuffer"` (deferred — the default) writes albedo/normal/metallic+emissive/roughness+AO/velocity/depth into a G-Buffer that a later fullscreen lighting pass consumes; `"simple"` is a forward path for content that doesn't need deferred lighting. The full stage order — depth prepass, G-Buffer, shadow maps, deferred lighting, sky, transparent, post-process — is documented in [Render Pipeline](/architecture/render-pipeline/).

What this means in practice:

- **Opaque geometry** should render in the opaque pass and write depth. **Transparent geometry** belongs in the transparent pass, which sorts back-to-front — putting translucents in the opaque pass is the classic "hole punched in glass" bug.
- **Lighting is decoupled from geometry**: adding a light doesn't recompile material shaders; the deferred lighting pass reads the G-Buffer. Dynamic point/spot lights are packed into fixed-size storage buffers (`MAX_POINT_LIGHTS` 32, `MAX_SPOT_LIGHTS` 8 in the core lighting types). A clustered-lighting pass exists in core but is not the stock pipeline path.
- **Post-processing** is a chain after the main lighting — see the postfx library below.

## FrameGraph and render passes

The `FrameGraph` is a DAG of `RenderPass` objects. Declaring resources through the graph buys you:

- **Automatic resource aliasing** — transient textures are reused across passes whose lifetimes don't overlap
- **Usage/transition handling** — read/write transitions are inserted automatically
- **Build-time validation** — missing dependencies fail at `compile()`, not mid-frame
- **Pipeline caching** — render pipelines are cached and specialized per pass

The graph is (re)compiled with `graph.compile(device, width, height)` whenever the pass list or surface size changes — recompilation pools and reuses the previous compile's transient textures whose specs are unchanged, so pass-list churn doesn't thrash VRAM. Execution is per frame, per viewport. `AppRenderer` owns and drives this cycle for its registered passes; apps building directly on `FrameGraph` drive it themselves. To add a custom pass, subclass `RenderPass`:

```typescript
import { RenderPass, type FrameGraphBuilder, type RenderContext } from "@downdraft/engine";

class MyPass extends RenderPass {
  name = "my-pass";

  prepare(device: GPUDevice): void {
    // create pipelines, buffers, bind groups — called on init and after device loss
  }

  setup(builder: FrameGraphBuilder): void {
    // declare which graph textures this pass reads/writes
  }

  execute(ctx: RenderContext): void {
    // record commands — ctx.device, ctx.encoder, ctx.viewProj, viewport info, dt
  }

  destroy(): void {
    // release GPU objects (called on hot-reload / shutdown)
  }
}
```

Key contract points:

- `viewDependent` (default `true`) controls viewport behavior: view-independent work (shadow maps, scene data uploads, compute) should set `pass.viewDependent = false` so it runs once per frame instead of once per viewport.
- `prepare()` must be idempotent — it is re-run after device loss/recovery, and everything created inside it must be recreateable.
- Graph-owned resources are declared in `setup()`; imported frame targets (the surface texture, depth) are bound per frame.

Built-in passes live in `core/src/render/passes/` and cover the standard pipeline — opaque (G-Buffer), transparent, depth prepass, shadow mapping (including cascaded and point/spot shadows), deferred lighting, skybox/sky-dome, decals, skinning, debug visualization — plus optional passes for water, volumetrics, reflections, and terrain. Most apps don't instantiate these directly; higher-level libraries (`entities`, `terrain`, `water`, `lighting`) register them through renderer modules.

## Split-screen and viewports

The renderer supports 1–4 viewports, each with its own camera. View-independent passes run on the first viewport only; camera-driven passes repeat per viewport with the surface attachments re-bound.

## Meshes

`MeshBuilder` generates procedural geometry with correct normals — the reliable baseline when debugging mesh artifacts:

```typescript
import { MeshBuilder } from "@downdraft/engine";

const cube = MeshBuilder.cube(1);                    // size
const plane = MeshBuilder.plane(10, 10, 32);         // width, depth, segments
const sphere = MeshBuilder.sphere(0.5, 32, 16);      // radius, widthSegs, heightSegs
```

Beyond the builder, the mesh layer (`core/src/mesh/`) covers custom vertex layouts, skinned meshes (`buildSkinnedMeshFromGLTF`), parametric surfaces, CSG, and greased-line rendering. GLTF/GLB assets load through the `models` library rather than hand-rolled importers.

## Materials

A `Material` binds WGSL shader source (or a compiled shader graph) to uniforms, textures, blend mode, and cull mode. `MaterialLibrary` is both a registry and a factory for the stock set:

```typescript
import { MaterialLibrary } from "@downdraft/engine";

const lib = new MaterialLibrary();
const pbr = lib.createPBR("my-pbr");       // also: createUnlit, createPhysical, createToon,
                                           // createMatcap, createNormal, createSkybox,
                                           // createParticle, createPostProcess, …
```

Material types (`MaterialType`): `pbr`, `physical`, `toon`, `matcap`, `normal`, `depth`, `shadow`, `unlit`, `sss`, `sprite`, `line`. Blend modes: `opaque`, `alpha-blend`, `alpha-clip`, `additive`. The **material graph** (`@downdraft/engine/shader-graph`) compiles node-based material descriptions to WGSL with validation, including variant permutations (`compileVariant`, `enumerateVariants`) for hybrid shaders.

Two material pitfalls account for most "why is my mesh black/inside-out" reports — cull mode and winding, and missing/degenerate normals. Both are catalogued with screenshots in [Visual Debugging](/guides/visual-debugging/).

## Lighting

Core light types (`core/src/render/lighting.ts`): directional, point, spot, hemisphere, and rect-area lights, plus shadow settings. The `lighting` library (`@downdraft/engine/libraries/lighting`) provides `LightingLib` — an engine-library descriptor that auto-wires the light system through the declarative `libraries: [LightingLib]` mechanism (see [Module System](/architecture/module-system/)).

## Post-processing

The `postfx` library provides `PostProcessStack` (20+ effects: tonemapping, bloom, FXAA/TAA, depth of field, color grading LUTs, and stylistic effects) and the `PostfxLib` engine-library descriptor with its `PostProcessStackTok` typed token:

```typescript
import { PostfxLib, PostProcessStackTok } from "@downdraft/engine/libraries/postfx";

startApp({
  libraries: [PostfxLib],
  // inject PostProcessStackTok where you configure the effect chain
});
```

## GPU device and adapter selection

Don't call `navigator.gpu.requestAdapter()` directly in app boot code — device acquisition goes through the host's adapter policy (hardware/software selection, crash latching, ICD narrowing). The renderer borrows the shared native device when one exists. See `AGENTS.md`'s GPU adapter policy section and [Native Platform](/architecture/native-platform/).

## Further reading

- [Render Pipeline](/architecture/render-pipeline/) — the deferred stage order in detail
- [GPU Worker Reattach](/architecture/gpu-worker-reattach/) — running GPU compute/render passes in worker threads
- [Visual Debugging](/guides/visual-debugging/) — symptom-to-fix atlas for rendering artifacts
- [Animation](/guides/animation/) — skinned meshes and GPU skinning passes
- [Particles](/guides/particles/) — the GPU particle render/compute passes
