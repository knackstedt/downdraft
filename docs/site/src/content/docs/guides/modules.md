---
title: Modules
description: Using engine libraries, feature modules, and typed DI in an app
---

DownDraft has a tiered extension system with three layers:

1. **Engine libraries** (`@downdraft/engine/libraries/*`) — standard building blocks (water, physics, terrain, audio, persistence, …). Used directly, or declared via `EngineLibrary` descriptors for auto-wiring.
2. **Engine modules** (`@downdraft/engine/modules/*`) — opt-in features with a lifecycle + typed DI (html-ui, terrain, movement, camera-controls, debug, webui, …).
3. **App modules** (`@<app>/module-*`) — your own app-specific systems written against the same `Module` interface.

> **Terminology:** "module" means these compile-time DI units. "Plugins"
> are the *user-authored runtime* modding system (`plugin.json`/`mod.json`
> under `<app>/plugins/`) — a different thing entirely, covered in
> [Plugins](/guides/plugins/).

## Using engine libraries

Libraries with an `EngineLibrary` descriptor can be declared on the
`AppModule` — the host allocates their SAB channels, creates sim-side
systems and renderer-side passes, and registers their DI tokens:

```ts
import { startApp } from "@downdraft/engine/app/main";
import { WaterLib } from "@downdraft/engine/libraries/water";
import { PhysicsRapierLib } from "@downdraft/engine/libraries/physics-rapier";

startApp({
  libraries: [
    WaterLib,
    [PhysicsRapierLib, { maxEntities: 8192 }],   // [lib, config] tuple overrides defaults
  ],
  // ...
});
```

| Library | Descriptor | Tokens provided |
|---------|-----------|----------------|
| water | `WaterLib` | `WaterWriterTok`, `WaterReaderTok` |
| physics-rapier | `PhysicsRapierLib` | `PhysicsAPITok` |
| marching-cubes | `MarchingCubesLib` | `TerrainStreamingConfigTok` |

Every library also exports its bare classes (`WaterBufferWriter`,
`RapierPhysicsBackend`, …) as an escape hatch — import and wire them
directly when the descriptor doesn't fit. The full inventory is in
[Module System](/architecture/module-system/).

## Using feature modules

Feature modules use a factory pattern — config goes in at creation time —
and register into a `ModuleHost`. Renderer-side modules typically install
through the renderer:

```ts
import { createHtmlUi } from "@downdraft/engine/modules/html-ui";

ctx.renderer.useRendererModule?.(createHtmlUi({ build(ui) { /* ... */ } }));
```

Sim-side and cross-thread modules register on the app's module host:

```ts
import { createTerrainModule } from "@downdraft/engine/modules/terrain";

appWorld.moduleHost.useModules([
  createTerrainModule({ streaming: { baseVoxelSize: 0.5 }, meshWorkerCount: 4 }),
  // ...more modules — activated in dependency-resolved topological order
]);
```

`useModules()` is the batch path (topological activation, full graph
validation); `registerModule(m)` registers and immediately activates a
single module.

### Available engine modules

| Module | Package | Description |
|--------|---------|-------------|
| terrain | `@downdraft/engine/modules/terrain` | Composes marching-cubes + LOD + streaming + deformation |
| movement-3d | `@downdraft/engine/modules/movement-3d` | 3D first/third-person movement (walk, run, swim, fly) |
| movement-2d | `@downdraft/engine/modules/movement-2d` | 2D top-down/side-scroll movement |
| sailing | `@downdraft/engine/modules/sailing` | Sailing mechanics (wind, buoyancy, rudder, hull drag) |
| debug | `@downdraft/engine/modules/debug` | Debug overlays, transform gizmos, scene inspector, devtools data bridge |
| camera-controls | `@downdraft/engine/modules/camera-controls` | Camera modes (free, follow, orbit) |
| html-ui | `@downdraft/engine/modules/html-ui` | Blitz HTML/CSS app UI, rasterized in a worker — see [HTML UI](/guides/html-ui/) |
| webui | `@downdraft/engine/modules/webui` | Heavyweight real-browser UI tier (CEF/WPE web views) |
| native-osr | `@downdraft/engine/modules/native-osr` | World-space Blitz panels composited into the 3D scene |
| controller-ui | `@downdraft/engine/modules/controller-ui` | Controller/ten-foot UI support |
| vitals | `@downdraft/engine/modules/vitals` | Health/damage/death/respawn/meters system |
| mcp | `@downdraft/engine/modules/mcp` | Editor MCP endpoint backed by the live world — see [MCP](/guides/mcp/) |
| editor | `@downdraft/engine/modules/editor` | Editor shell, viewport, selection, commands |
| xr | `@downdraft/engine/modules/xr` | Browser-only WebXR VR/AR prototype (unsupported on native) |

## Writing your own module

App modules implement the same `Module` interface with typed
`ResourceToken<T>` DI:

```ts
import { resourceToken, type Module } from "@downdraft/engine";

export const WeatherState = resourceToken<{ windSpeed: number }>("weatherState");
export const SailingState = resourceToken<{ speed: number }>("sailingState");

export const SailingModule: Module = {
  name: "sailing",
  version: "1.0.0",
  requires: [WeatherState],   // validated before register()
  provides: [SailingState],   // checked for duplicates
  register(ctx) {
    const weather = ctx.inject(WeatherState);        // typed; throws if absent
    ctx.provide(SailingState, { speed: weather.windSpeed });
    ctx.onDispose(() => { /* cleanup on unload */ });
  },
};
```

- `ctx.provide(token, value)` — typed write; a duplicate is a hard error in
  strict-diagnostics mode.
- `ctx.inject(token)` — typed read; throws when no provider exists.
  `ctx.injectOptional(token)` returns `undefined` instead.
- `provides`/`requires` — the host validates the dependency graph at
  activation; `useModules()` activates in topological order.

Rules of thumb: one module per feature, config through the factory, tokens
for everything another module might need, and always register an
`onDispose` if you allocate resources (the strict-diagnostics leak check
warns otherwise).

## Internals

The cross-thread contract (sim vs renderer module hosts, shared tokens,
version-conflict detection), strict-diagnostics mode, the doctor panel,
and the engine/app boundary rules are architecture topics — see
[Module System](/architecture/module-system/).
