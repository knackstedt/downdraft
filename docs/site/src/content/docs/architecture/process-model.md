---
title: Process Model
description: Single-process native runtime and its execution contexts
---

DownDraft's native runtime is **one operating-system process**. The process embeds no browser and creates no renderer process: a winit window, one wgpu device, the app renderer, host services, and the JavaScript runtime all share the same address space. Isolation and parallelism come from worker threads, SharedArrayBuffer (SAB), and explicit ownership rules — not from IPC or process sandboxes.

The JavaScript runtime is interchangeable: Bun is the default and packaging compiler, Node and Deno are supported hosts. Runtime-specific FFI is hidden behind `packages/platform-native/src/ffi/ffi-adapter.ts`.

```
┌──────────────────────────────────────────────────────────────────┐
│ App process (Bun / Node / Deno)                                  │
│                                                                  │
│ Main thread                                                      │
│  • src/native-entry.ts → runNativeAppModule()                    │
│  • createNativeHost(): winit window, wgpu adapter/device/surface │
│  • HostAPI bridge on globalThis.downdraft (direct function calls)│
│  • AppRenderer, module hosts, UI compositing, MCP server         │
│                                                                  │
│  postMessage/RPC/control events ────────┐                        │
│  SharedArrayBuffer state channels ──────┼───────┐                │
│                                         │       │                │
│  ┌────────────────┐   ┌───────────────┐ │ ┌─────┴─────────────┐  │
│  │ services worker│   │ sim worker    │ │ │ html-ui worker    │  │
│  │ FileSaveStore  │   │ ECS world,    │ │ │ Blitz documents + │  │
│  │ SQLite cache   │   │ app systems,  │ │ │ raster/upload     │  │
│  └────────────────┘   │ physics       │ │ └───────────────────┘  │
│                       └───────────────┘                          │
│  ┌────────────────┐   ┌────────────────┐   ┌──────────────────┐  │
│  │ task workers   │   │ plugin workers │   │ GPU-producing    │  │
│  │ mesh/decode/…  │   │ worker-js/wasm │   │ workers (shared  │  │
│  └────────────────┘   └────────────────┘   │ device, optional)│  │
│                                            └──────────────────┘  │
└──────────────────────────────────────────────────────────────────┘
```

## Main thread / host

`createNativeHost()` in `packages/platform-native/src/native-host.ts` owns the persistent native layer:

- the `NativeWindow` event loop and `NativeSurface` render surface;
- the single wgpu instance, adapter, device, and queue used by the process;
- browser-shaped polyfills needed by engine code (`requestAnimationFrame`, input events, image decoding, storage, workers);
- the typed `HostAPI` installed as `globalThis.downdraft`;
- the `GpuShareBroker` and `GpuPassMailbox` used for worker GPU access;
- optional controller/secrets cdylibs, the MCP server, and host services.

There is no IPC boundary in the `downdraft.*` API. Saves, screenshots, dialogs, menus, tray control, display information, feature logs, and MCP requests are ordinary in-process calls. The contract types live in `packages/engine/app/src/shared/types.ts`; the implementation is `packages/platform-native/src/bridge/native-bridge.ts`.

`runNativeAppModule()` then evaluates the shared `AppModule` on this host. `startApp()` creates the renderer, starts the render loop, spawns or adopts the sim worker, routes sim events, wires saves, devtools, deterministic mode, and module lifecycle.

## Sim worker

The simulation normally runs in a dedicated worker thread. `createSimWorker()` (`packages/engine/core/src/worker/sim-worker-base.ts`) is the worker-side helper; `SimWorkerHost` / `BaseWorkerHost` is the renderer-side owner. The split is deliberate and is preserved on native:

- **Control plane** — RPC and `postMessage` (`init`, pause/resume/step, speed, save/load, app commands, events).
- **Data plane** — SAB channels for high-frequency state. See [SAB Communication](/architecture/sab-communication/).
- **State ownership** — the ECS world and app systems belong to the worker; the renderer consumes published state rather than reading world memory.

Some apps use `simFromRenderer` when the renderer itself constructs the worker. That is still the same execution model — it only changes which object is the worker host.

Worker lifecycle is serialized in `BaseWorkerHost`: shutdown RPCs are bounded, workers are terminated through their RPC proxy so pending calls reject, and engine workers are `unref()`ed where the runtime supports it. The dev shell's session tracker additionally tracks worker teardown during HMR.

## Services worker

The native host's blocking services are behind `HostServices` (`packages/platform-native/src/services/host-services.ts`). By default they run in a dedicated **services worker** (`services-worker.ts`); `DOWNDRAFT_SERVICES=inline` or `services: "inline"` runs the same implementation in-process for tests/debugging.

The services worker owns:

- `FileSaveStore` — `.ddsave` files under `<userData>/saves`;
- the SQLite-backed import cache beside the saves directory.

The bridge exposes this through the typed `HostSaveStore` (`services/host-save-store.ts`). In the normal native save flow the sim worker serializes `stateJson`, the renderer-side save path parses it into a `SaveState`, grafts renderer metadata into `components.renderer`, and writes the typed state to `HostSaveStore`. There is **not** a separate save worker receiving a streaming serialization over a `MessageChannel`; the older documentation's description was inaccurate.

`scopeServicesForPlugin()` already namespaces plugin save slots and hides the import cache. It is a seam for the future plugin sandbox, not evidence that plugins are currently capability-isolated at the runtime level.

## Other worker families

- **Task workers** — `TaskPool` (`core/src/worker/task-pool.ts`) dispatches named jobs round-robin with optional key affinity. Results can carry transfer lists for zero-copy return of large buffers.
- **html-ui workers** — raster Blitz documents and, on native, may upload dirty rectangles directly through the shared GPU device. See [UI Architecture](/architecture/ui-architecture/).
- **Plugin workers** — `worker-js` plugins may run in their own worker; WASM plugins always do. Thread choice is an isolation/scheduling boundary, not a full security sandbox. See [Plugin Internals](/architecture/plugin-internals/).
- **GPU-producing workers** — workers can attach a non-owning view of the host device, create resources, encode passes, and return command buffers for ordered submission. See [GPU in Workers](/architecture/gpu-worker-sharing/).

## Communication summary

| Boundary | Mechanism | Typical data |
|---|---|---|
| app/renderer ↔ host | direct `downdraft.*` calls | saves, dialogs, window state, screenshots, MCP |
| renderer ↔ sim worker | RPC/postMessage | lifecycle, commands, events, save/load control |
| renderer ↔ sim worker | SAB channels | transforms, input, weather, water/terrain fields, audio positions |
| host ↔ services worker | RPC/postMessage | save store operations, SQLite import-cache operations |
| renderer ↔ task/UI/plugin workers | postMessage, sometimes SAB | jobs, raster frames, plugin events, profiling data |
| GPU workers ↔ owner | shared device cells + command refs | liveness/detach, exported command buffers and resources |

## Failure and recovery semantics

There is no automatic engine-wide sim-worker crash supervisor with a two-crash policy. `CrashRecoveryManager` exists as an optional utility exported from core, but apps must instantiate and wire it themselves; it is not part of `startApp()`'s default worker lifecycle. A worker error normally surfaces through the host/RPC layer and rejects pending calls.

Device loss is restart-based today. The shared-device cells are marked dead, worker GPU views become invalid, and `__ddRequestRestart` routes to an in-process session restart under the dev shell or a detached process respawn in a packaged/direct run. In-place worker reattachment is future work; see [GPU Worker Reattach](/architecture/gpu-worker-reattach/).

Shutdown ordering matters because a worker inside a synchronous FFI call can otherwise wedge process teardown:

1. `retireAllSharedDevices()` raises detach/dead flags and waits briefly for GPU workers to detach;
2. session/app teardown stops sim, UI, task, and plugin workers;
3. the host destroys the window surface;
4. the device is destroyed, then the wgpu instance is released.

`NativeHostContext.destroy()` is idempotent and also marks all shared-device cells dead as a synchronous kill switch.
