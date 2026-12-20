---
title: Render Pipeline
description: Deferred WebGPU rendering pipeline, frame graph, and frame submission structure
---

DownDraft renders through a deferred WebGPU pipeline executed by `AppRenderer` (`packages/engine/core/src/render/app-renderer.ts`), with a Bevy/RDG-style `FrameGraph` managing passes and transient resources.

## Frame structure: one submit per frame

The defining property of the frame loop: **exactly one `queue.submit` per frame, at end of frame**. Mid-frame `queue.submit` calls are intercepted by the `frameSubmitSink` and their command buffers are collected in call order into the frame batch. This gives the frame a single, well-defined ordering point:

```
drain("preSubmit")   worker passes from GpuPassMailbox
  ↓
per-viewport renderViewport() → FrameGraph execute (shared encoder)
  ↓
drain("preUi")       worker passes that must land under the UI
  ↓
UI composite pass    (html-ui panels, devtools, overlays)
  ↓
queue.submit(…)      the frame's single submit → auto-present
```

`getCurrentTexture()` may return `null` (resize, occlusion) — passes must tolerate a missing frame target, and dirty-skip compositors must use `peekCurrentTexture()` instead (see [Native Platform](/architecture/native-platform/#surface-and-frame-semantics)).

## Damage-gated rendering

Apps can opt into damage-only rendering (`damageOnly`): the render loop skips frames with no damage, tracking damage through `consumeFrameDamage`. GPU worker passes pushed into the `GpuPassMailbox` re-arm the damage gate via `onPush` so offscreen work doesn't get slept through. An idle keepalive (`damageIdleMs`) forces an occasional frame so time-dependent state (cursors, focus rings, timestamps) can't freeze indefinitely.

## FrameGraph

`FrameGraph` (`core/src/render/frame-graph.ts`) is a render DAG in the RDG tradition:

- **Topological scheduling** — Kahn's algorithm; ties break in registration order. Edges are inferred from resource usage: WAW/RAW/WAR dependencies between passes over shared resources.
- **Transient resource aliasing** — transient textures are aliased by lifetime: resources whose live intervals don't overlap reuse the same allocation, with cross-compile pooling so identical formats/sizes recycle frame to frame.
- **Slot ordering** — `SlotRegistry` for passes that must execute in a fixed slot order within the graph.
- **Validation** — the graph warns on read-before-produce and other malformed dependency shapes at build/compile time.
- **Device-loss recovery** — `invalidatePhysicalResources` drops cached physical resources so the graph can be recompiled against a new device.
- **Imported resources** — externally-owned handles imported into the graph under `"color"`/`"depth"` names are deduplicated by name, so multiple passes referencing the frame target share one logical resource.

## Deferred pipeline stages

Within a viewport's graph execution, the deferred pipeline stages are:

1. **Depth prepass** — early-Z for occlusion, reduces overdraw in the geometry pass.
2. **G-buffer pass** — opaque geometry to multiple render targets: albedo, packed normals, metallic+emissive, roughness+AO, velocity (for TAA), depth.
3. **Shadow maps** — cascaded shadow maps for directional lights, point shadow maps for point lights.
4. **Deferred lighting** — fullscreen pass reading G-buffer + shadows, with clustered light assignment for dynamic lights (directional, point, spot, ambient/fog).
5. **Sky** — atmospheric scattering, sun/moon, weather blending.
6. **Transparent pass** — back-to-front transparent geometry (water, particles, clouds).
7. **Post-process chain** — configurable `PostProcessStack`: tonemapping, bloom, FXAA/TAA, depth of field, Sobel edges, afterimage, ASCII, color grading LUTs, pixelation. Individual effects are controllable at runtime through devtools commands (`fx.*`).

## Viewports

Split-screen supports 1–4 viewports. Each viewport renders independently with its own camera through `renderViewport` on a shared encoder; offscreen targets are cleared on the first viewport and loaded on subsequent ones.

## Frame rate limiting

A frame limiter exists for X11 multi-monitor setups where the loop is driven at the fastest monitor's refresh rate — an adaptive accumulator skips frames when the frame interval runs faster than the target frame time.

## GPU profiling

When timestamp queries are supported, per-pass GPU timings and draw/triangle counts are collected per pass (sky, terrain, entities, water, particles, etc.) and exposed through the telemetry collector, devtools providers, and MCP tools. See [Profiling](/architecture/profiling/).

## Related

- [GPU in Workers](/architecture/gpu-worker-sharing/) — the pass mailbox and cross-thread ordering
- [GPU Adapter Policy](/architecture/gpu-adapter-policy/) — how the device being rendered on is chosen
- [UI Architecture](/architecture/ui-architecture/) — the composite pass at end of frame
