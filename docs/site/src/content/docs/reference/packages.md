---
title: Packages
description: npm packages and @downdraft/engine subpath exports
---

DownDraft is a Bun workspace monorepo, but most of the engine ships inside a
**single npm package** — `@downdraft/engine` — whose libraries, modules, and
tools are reached through subpath exports. The distinction matters: there is
no `@downdraft/engine-libraries-water` package; you import
`@downdraft/engine/libraries/water`.

## npm packages

Published under the `@downdraft` scope, versioned in lockstep from the root
`package.json`:

| Package | Description |
|---|---|
| `@downdraft/engine` | Engine core + all libraries/modules as subpath exports (below) |
| `@downdraft/platform-native` | Native runtime host — winit windowing, wgpu device, HostAPI bridge, dev shell, MCP endpoint. Binds the Rust `libdowndraft_platform` cdylib over FFI (`bun:ffi`/`koffi`/`Deno.dlopen`); postinstall fetches prebuilt natives |
| `@downdraft/cli` | The `draft` command-line tool — scaffolding, dev shell launcher, release packaging, assets, MCP client, plugin scaffolding |
| `@downdraft/devtools` | GPU-rendered devtools surface — standalone viewer (`draft devtools`) or embedded in-app overlay |

### Prebuilt binary packages

Optional platform dependencies carrying compiled artifacts — the right one
is selected by `os`/`cpu` at install time; never depend on them directly:

| Package | Contents |
|---|---|
| `@downdraft/native-linux-x64` / `native-linux-arm64` | `libdowndraft_platform` + engine cdylibs for Linux |
| `@downdraft/native-darwin-x64` / `native-darwin-arm64` | same for macOS |
| `@downdraft/native-win32-x64` | same for Windows |
| `@downdraft/native-mobile-android-arm64` / `-x64` | `libnode.so` for Android (embedded Node runtime) |
| `@downdraft/native-webui-cef-linux-x64` / `-arm64` | Optional CEF/Chromium runtime for the webui tier |
| `@downdraft/webui-cef` | Opt-in CEF/Chromium webview runtime wrapper for heavyweight webui views |

`node-mobile-recipe` (`packages/node-mobile`) is private — the overlay
recipe that builds `libnode.so` for Android from pinned upstream Node.

## `@downdraft/engine` subpath exports

Every export ships with a `downdraft-source` condition (TypeScript source,
used inside the monorepo and for engine HMR) and a default pointing at the
pre-built `dist/` tree. Wildcard exports (`./libraries/<name>/*`) exist for
deep imports; the table lists only the canonical entry points.

### Core

| Subpath | Contents |
|---|---|
| `@downdraft/engine` | Main entry — core runtime surface (ECS, renderer, module/DI, platform, input, SAB, workers, save system, logging) |
| `@downdraft/engine/ecs` | ECS: World, Entity, Component, Archetype, Query, System, Schedule, Events, Hierarchy |
| `@downdraft/engine/render` | Render core: device, surface, frame graph, passes, pipelines, bind groups |
| `@downdraft/engine/render/bindless` | Bindless texture/buffer arrays and the shader-side bindless contract |
| `@downdraft/engine/scene` | Scene, layers, cameras, checkpoints |
| `@downdraft/engine/assets` | Asset manager, loaders, importer, LOD, cache |
| `@downdraft/engine/material` | Material system + shader library |
| `@downdraft/engine/shader-graph` | Material/shader graph compiler and validator |
| `@downdraft/engine/animation` | Clips, players, state machines, skeletons, retargeting |
| `@downdraft/engine/particles` | Particle emitters, simulation, compute/render passes |
| `@downdraft/engine/physics` | Physics interface, registry, realms, bodies, colliders, raycast |
| `@downdraft/engine/module` | Module system: Module, ModuleHost, typed DI tokens, cross-thread tokens |
| `@downdraft/engine/library` | `EngineLibrary` descriptor contract for declarative wiring |
| `@downdraft/engine/plugin` | PluginHost, manifests, permissions, worker/WASM/QuickJS loaders |
| `@downdraft/engine/profiling` | Profiling/telemetry collectors |
| `@downdraft/engine/util` | Shared utilities (logger, math, misc) |

### App bootstrap

| Subpath | Contents |
|---|---|
| `@downdraft/engine/app` | Runtime-agnostic app bootstrap (`startApp`/`bootstrapApp`, HostAPI types) |
| `@downdraft/engine/app/main` | Main-thread side: `AppModule`, `createBaseAppStoreState`, `createSimWorker`, `SimWorkerHost`, `createSaveSystem`, `createStandardAutomationTools`, `createMcpHarness` |
| `@downdraft/engine/app/shared` | Code shared across main/sim/worker boundaries (types, MCP discovery/proxy) |
| `@downdraft/engine/app/main/downdraft-base.css` | Base stylesheet for the app shell |

### MCP (Model Context Protocol)

| Subpath | Contents |
|---|---|
| `@downdraft/engine/mcp` | MCP server (JSON-RPC), tool registration, `MCPServer` |
| `@downdraft/engine/mcp/client` | `AppClient` / `launchApp` — discovery, handshake, process lifecycle for automation (Node + Bun) |
| `@downdraft/engine/mcp/resources` | MCP resources support |
| `@downdraft/engine/mcp/prompts` | MCP prompts support |

### Tooling & testing

| Subpath | Contents |
|---|---|
| `@downdraft/engine/asset-bake` | Node-only asset optimization/bake pipeline |
| `@downdraft/engine/test` | Test utilities (visual/vision assertions) |
| `@downdraft/engine/lint-plugin` | Oxlint JS plugin with DownDraft house rules (`jsPlugins` in `.oxlintrc.json`) |

### Engine libraries

Libraries export `EngineLibrary` descriptors (e.g. `WaterLib`,
`PhysicsRapierLib`) for declarative wiring in `AppModule.libraries[]`, plus
bare class exports as an escape hatch.

| Subpath | Description |
|---|---|
| `libraries/asset-browser` | In-app asset browser UI |
| `libraries/audio-kira` | Kira audio backend (Rust FFI cdylib `libdowndraft_audio`) |
| `libraries/blitz-ui` | Blitz/vello UI rasterization cdylib FFI |
| `libraries/character` | Character system |
| `libraries/controller` | Controller input |
| `libraries/devtools` | Devtools host and panels |
| `libraries/entities` | Generic model renderer shared by apps |
| `libraries/game-world` | 3D sandbox-world toolkit: destructible/deformable props, physical materials, liquid volumes, pourables, portals, host-authoritative multiplayer session layer (adapter-driven) |
| `libraries/gaussian-splats` | Gaussian splat rendering |
| `libraries/gpu-kernels` | Shared GPU compute kernels |
| `libraries/html-ui-kit` | Widget/theme/navigation kit for html-ui |
| `libraries/inspectable` | Schema'd registry of named app-state nodes automation can read/write semantically (`inspectable_list/get/set`) |
| `libraries/lighting` | Lighting system |
| `libraries/marching-cubes` | Voxel terrain with LOD and deformation |
| `libraries/models` | Model loading and management (+ `models/fbx`, `models/codecs`) |
| `libraries/navmesh` | Navigation mesh generation and pathfinding |
| `libraries/networking` | WebSocket transport, state replication, RPCs |
| `libraries/pathfinding-2d` | 2D pathfinding |
| `libraries/persistence` | Versioned compressed save stores, incremental binary records, `AutosaveManager` |
| `libraries/physics-native` | Pure-TypeScript physics backend (`NativePhysicsBackend`); despite the name, no native dependency |
| `libraries/physics-rapier` | Rapier3D physics backend — Rust cdylib over FFI on the native runtime, WASM fallback elsewhere |
| `libraries/postfx` | Post-processing stack (chainable effects) |
| `libraries/recast` | Recast navmesh generation bindings |
| `libraries/sand` | Falling-sand simulation |
| `libraries/stickman` | Stickman character system |
| `libraries/surface-nets` | Surface-nets mesh extraction from voxel fields |
| `libraries/water` | Gerstner wave water rendering, buoyancy, shore/wake interactions |
| `libraries/weather` | Weather system |
| `libraries/weatherfx` | Weather visual effects |
| `libraries/webui` | Heavyweight browser-backed UI tier — real web engine views (CEF/Chromium on desktop, WPE/WebKit on linux+android) |

### Feature modules

Modules use the factory pattern (`createXxxModule(config)`) with typed DI
tokens; apps register them via `moduleHost.useModules([...])`.

| Subpath | Description |
|---|---|
| `modules/camera-controls` | Camera input and control modes |
| `modules/controller-ui` | Controller/ten-foot UI support |
| `modules/debug` | Devtools data/backend module (the visible overlay is `@downdraft/devtools`) |
| `modules/editor` | Editor tooling (+ `modules/editor/commands`) |
| `modules/html-ui` | Blitz HTML/CSS app UI, rasterized in a worker |
| `modules/mcp` | In-app MCP automation harness |
| `modules/movement-2d` | 2D movement system |
| `modules/movement-3d` | 3D movement system |
| `modules/native-osr` | Offscreen rendering (native WebGPU surfaces) |
| `modules/sailing` | Sailing mechanics |
| `modules/terrain` | Terrain system |
| `modules/vitals` | Vitals (health/stamina/etc.) system |
| `modules/webui` | Webui views as an engine feature module |
| `modules/xr` | Browser-only WebXR / VR prototype (unsupported on native) |

## Native Rust crates

Not npm packages — built by `native.yml` and shipped inside the
`@downdraft/native-*` binary packages:

| Crate | Location | cdylib |
|---|---|---|
| `downdraft-platform` | `packages/platform-native/native-rs` | `libdowndraft_platform` — winit windowing, wgpu device, HostAPI |
| `downdraft-controller` | `packages/platform-native/native-controller` | `libdowndraft_controller` |
| `downdraft-secrets` | `packages/platform-native/native-secrets` | `libdowndraft_secrets` (OS keychain) |
| `downdraft-physics` | `packages/engine/libraries/physics-native/native` | `libdowndraft_physics` — Rapier3D cdylib used by `physics-rapier` on native |
| `downdraft-audio` | `packages/engine/libraries/audio-kira/native` | `libdowndraft_audio` |
| `downdraft-blitz-osr` | `packages/engine/libraries/blitz-ui/native-osr` | `libdowndraft_blitz_osr` |
| `downdraft-android` | `packages/android-shell` | `libdowndraft_android` (NativeActivity shell; statically links `downdraft-platform`, embeds libnode) |

## App libraries & modules

App-specific code lives in each app repo's `libraries/` and `modules/`
directories, conventionally packaged as `@<app-scope>/library-*` (bare
classes, no lifecycle) and `@<app-scope>/module-*` (lifecycle + typed DI),
following the same split as the engine. No engine package depends on any
app package.
