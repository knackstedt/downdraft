---
title: Particles
description: Particle system with configurable emitters
---

DownDraft's core particle system (`core/src/particles`) provides emitter definitions, a CPU simulator, and an instanced billboard render pass, plus GPU compute-pass building blocks. Use it for effects like fire, smoke, sparks, and explosions. For production-scale GPU particles with collision and LOD (rain, snow, weather), look at the `weatherfx` library first — it is the complete GPU implementation.

## Basic usage

```typescript
import { ParticleSystem, createFireEmitter } from "@downdraft/engine";

const particles = new ParticleSystem({
  maxParticlesPerEmitter: 5000,
  useGPUCompute: true,           // simulate + render without CPU readback
  surfaceFormat: "rgba16float",  // must match the target the pass renders into
});
particles.prepare(device);       // device from your renderer

const emitterId = particles.registerEmitter(
  createFireEmitter({ position: [0, 1, 0] }),
);

// per frame, before encoding the pass that draws particles:
particles.update(dt);

// inside a render pass's execute(), with the camera matrices:
particles.render(ctx, viewProj, cameraPos);
```

`render(ctx, viewProj, cameraPos)` draws instanced billboards into the pass encoder on `ctx` — it must be called from inside a frame-graph pass whose target matches `surfaceFormat`. The render pass is camera-facing billboarded quads with an optional texture (`ParticleRenderPass.setTexture`) and additive-or-normal blending per emitter.

## CPU and GPU compute paths

`useGPUCompute: true` runs emission and integration in compute shaders and renders the resulting instance buffer directly — there is no CPU readback or per-frame repacking. It supports the same core emitter behavior as the CPU path: point/sphere/box/cone/disc emission shapes, fractional emission accumulation, speed/lifetime/size variance, color and size interpolation, gravity, drag, rotation, and per-emitter additive or alpha blending.

`useGPUCompute: false` uses a per-emitter CPU simulator and compacts/uploads only live particles each frame. The CPU path is often sufficient for thousands of particles and is easier to inspect or customize; the GPU path avoids the upload and is the better default for high-count visual noise. Neither core path provides particle collision, lighting, sorting, or LOD. The `weatherfx` library (`@downdraft/engine/libraries/weatherfx`) is the reference for that fuller GPU pipeline — compute simulation, instanced rendering straight from GPU buffers, voxel collision, and LOD — wired as an engine library (`WeatherFxLib`, `WeatherFxTok`).

Some declarative fields are still reserved rather than implemented by the stock renderer: `textureIndex` (the pass has one texture slot, not an atlas selector), `worldSpace` (emitter positions are always interpreted in world space), and positive `loops` (continuous emitters do not yet count emission cycles). `active: false` does pause emission and drops any fractional emission backlog rather than releasing it as a burst on resume.

## Built-in emitters

| Factory | Character |
|---|---|
| `createFireEmitter` | Upward velocity, additive orange glow, color fade and size shrink over lifetime |
| `createSmokeEmitter` | Slow upward drift, expansion, low alpha |
| `createSparkEmitter` | Fast short-lived additive points with gravity |
| `createExplosionEmitter` | Radial burst, high initial speed with rapid decay |

All four are presets over the same data shape — they are starting points, not special cases:

```typescript
import { createParticleEmitter } from "@downdraft/engine";

const emitter = createParticleEmitter({
  position: [0, 1, 0],
  shape: { type: "cone", size: [0.3, 1, 0.3] },  // point | sphere | box | cone | disc
  emissionRate: 120,          // particles per second
  maxParticles: 2000,
  direction: [0, 1, 0],
  speed: 3, speedVariance: 0.8,
  lifetime: 1.5, lifetimeVariance: 0.4,
  startColor: [1, 0.6, 0.1, 1],
  endColor: [0.2, 0.05, 0, 0],   // alpha-zero end = fade out
  startSize: 0.25, endSize: 0.02,
  gravity: [0, 1.5, 0],          // positive Y = buoyant, like fire
  drag: 0.6,
  blendAdditive: true,
  worldSpace: true,
});
```

`loops: 0` means emit forever. Positive loop counts are reserved metadata but are not enforced yet. Set `active: false` (or `updateEmitter(id, { active: false })`) to pause emission without destroying the emitter. `unregisterEmitter(id)` removes it entirely.

## Per-frame cost model

The CPU path's cost is `emissionRate × lifetime` live particles per emitter, integrated on the sim side, plus one packed upload and one instanced draw per emitter per frame. Thousands of particles per emitter is the design point (`maxParticlesPerEmitter` default 10 000); tens of emitters is fine, hundreds is not — consolidate emitters that share an effect rather than spawning one per entity.

## Integration notes

- Particle state is throwaway visual state: don't save it, don't replicate it, and don't drive gameplay off it. Gameplay events *cause* particles, never the reverse.
- Emitters are fire-and-forget visual noise — spawning them from sim events (explosions, footsteps, impacts) is the standard pattern. The `ParticleEmitter` ECS component exists for entity-attached emitter data.
- Transparent, additive-heavy overdraw is the usual performance cliff: large `startSize`/`endSize` values cost far more fill rate than high particle counts cost simulation time.

## Further reading

- [Rendering](/guides/rendering/) — frame-graph passes, transparent-pass ordering
- [Visual Debugging](/guides/visual-debugging/) — transparency sorting artifacts
- [Module System](/architecture/module-system/) — how `weatherfx` wires its GPU pipeline as a library
