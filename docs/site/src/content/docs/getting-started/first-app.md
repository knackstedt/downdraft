---
title: Your First App
description: Scaffold a DownDraft app, run it on the native runtime, and understand every file in the project
---

This walkthrough scaffolds an app with the `full` template — a visible ECS scene with a sim worker and a small instanced WebGPU renderer — and explains what each piece does. It assumes you have [Bun installed](/getting-started/installation/).

## Scaffold the project

```bash
bunx @downdraft/cli new my-app --template full
cd my-app
bun install
```

`draft new` accepts `--template` (`minimal` by default), `--name`, `--description`, `--author`, and `--force` for non-empty directories; run `bunx @downdraft/cli new --list-templates` to see what your CLI version ships:

| Template | Contents |
|---|---|
| `minimal` | Declarative `AppModule` skeleton — the smallest bootable app |
| `appmodule` | Renderer + sim worker with engine libraries, event routing, and save config |
| `physics` | ECS sim worker with falling, bouncing rigid-body-style shapes rendered as instanced meshes |
| `full` | ECS sim worker + `AppRenderer` — rotating cubes and spheres on a ground plane |
| `app` | Desktop-style UI app: one fullscreen html-ui document, no sim worker |

## Run it

```bash
bunx draft dev
```

A native window opens through WebGPU, showing rotating cubes and spheres on a ground plane. The template deliberately makes the whole sim→render path visible: the sim worker publishes transforms and colors into the standard sim shared array buffer, and `shape-renderer.ts` reads that buffer with a seqlock and draws the entities as instanced meshes. It is still a scaffold rather than a game — replace the simple shape pass with your own meshes, materials, and passes as the app grows; the [rendering guide](/guides/rendering/) covers that pipeline. Under the hood this is the dev shell: a JS-runtime process (Bun by default) hosting a winit window and the wgpu device, with an embedded Vite module runner providing hot module replacement. Leave it running for the next step.

## Project anatomy

```
my-app/
├── src/
│   ├── native-entry.ts    # Entry point — boots the app on the native runtime
│   ├── app-module.ts      # The declarative AppModule: renderer, sim, wiring
│   ├── sim-host.ts        # Main-thread host that spawns the sim worker
│   ├── sim-worker.ts      # The simulation — an ECS World in a worker thread
│   ├── shape-protocol.ts  # The sim→renderer SAB layout for visible shapes
│   └── shape-renderer.ts  # The instanced WebGPU pass that draws those shapes
├── assets/                # Models, sprites, audio, animations, packs
├── downdraft.config.json  # App identity + engine configuration
├── package.json
└── tsconfig.json
```

### `src/native-entry.ts` — the entry point

```ts
import { runNativeAppModule } from "@downdraft/platform-native";
import { appModule } from "./app-module";

await runNativeAppModule(appModule, {
  title: "my-app — Native",
  appId: "downdraft-my-app",
});
```

`runNativeAppModule` creates the window and GPU device, installs the in-process native bridge, and blocks until the window closes. Two options matter from day one:

- **`appId`** — **required**. It scopes the per-app userData directory (saves, import cache, localStorage, window identity) and must be unique per application. The convention is `downdraft-<name>`.
- **`title`** — the window title.

### `src/app-module.ts` — the declarative app

The `AppModule` is the shared description of your application: which renderer to construct, how to spawn the sim worker, the sim configuration, and lifecycle hooks. The same module drives development, testing, and packaged builds — there is one entry point, not one per target.

```ts
export const appModule: AppModule = {
  renderer: (surface) => new AppRenderer(surface),
  sim: () => new SimHost(),
  simConfig: { seed: 12345 },

  onReady: (ctx) => { /* install the shape pass, camera, and app wiring */ },
  onDispose: () => { /* cleanup on hot-reload */ },
};
```

### `src/sim-worker.ts` — the simulation

The simulation runs in a dedicated worker thread, isolated from rendering. `createSimWorker` owns the tick loop, fixed timestep, deterministic seeded RNG, and worker protocol — your file provides `onInit` and `onTick`. The `full` template registers two components (`Transform`, `Renderable`), spawns a ground plane and five entities, and adds a rotation system. A second render-prep system copies only the data the renderer needs — transform, dimensions, color, and mesh kind — into the shared sim buffer. ECS objects never cross the worker boundary.

```ts
createSimWorker({
  fixedDt: 1 / 60,
  onInit() {
    world = new World();
    // spawn entities, register systems...
  },
  onTick(dt) {
    world.step(dt);
  },
});
```

Because the sim is isolated and seeded, it can be deterministic — the same inputs produce the same simulation when sim code uses `ctx.rng` and avoids wall-clock entropy. That is what the testing harness and replays build on. See the [ECS guide](/guides/ecs/) for the full component/system API.

### `src/shape-renderer.ts` — the visible output

`shape-renderer.ts` is intentionally small, ordinary application rendering code rather than hidden engine machinery. It registers one frame-graph pass on `AppRenderer`, creates cube and sphere meshes with `MeshBuilder`, reads the sim buffer through `SimBufferReader`, and draws each shape kind with instanced WebGPU draw calls. `shape-protocol.ts` is the shared contract for which SAB fields the worker writes and the renderer reads.

This split is the template's central lesson: simulation owns authoritative state, the SAB carries a compact render snapshot, and the renderer owns GPU resources. Replace this file — not the worker boundary — when you move from primitive shapes to models, materials, lighting, or a scene graph.

### `downdraft.config.json` — app configuration

```json
{
  "name": "my-app",
  "version": "0.1.0",
  "native": {
    "appId": "downdraft-my-app",
    "title": "my-app"
  },
  "gpu": {
    "mode": "performance"
  }
}
```

This file is what marks the directory as a DownDraft app. The `native` block lets the dev shell create its early window with the same identity your entry will request; the `gpu` block selects the adapter policy (`"performance"` for hardware-only game-style apps, `"stability"` for graceful degradation in desktop apps). Optional fields configure the default JS runtime (`"runtime"`), HMR behavior, and the heavyweight web UI backend — see the [configuration reference](/reference/configuration/) when you need them.

## Make a change — watch HMR

With `draft dev` still running, open `src/sim-worker.ts` and change the spawn loop — say, `i < 5` to `i < 12`. Save the file. The dev shell classifies the change and applies the lightest sufficient update: a directed module swap for isolated edits, a sim-worker swap for sim code, escalating through session and host restarts only when the change requires it. You don't restart anything by hand.

## Inspect it — devtools

Press **F12** in the app window. The devtools overlay — a GPU-rendered surface drawn on top of your app, provided by `@downdraft/devtools` — shows the console, GPU statistics, performance metrics, scene state, and more. While hidden it costs nothing: no input capture, no GPU work.

For a deeper look from outside the app, run the standalone viewer in a second terminal:

```bash
bunx draft devtools
```

It attaches to running targets over the inspector, mirror, and feed channels — useful for watching flaky or crashing apps without taking them down. The full devtools architecture is covered in [Native DevTools](/architecture/devtools/).

## Drive it — MCP automation

In dev mode the app exposes an MCP automation endpoint, and the CLI can call it directly:

```bash
bunx draft mcp instances          # list running apps
bunx draft mcp screenshot out.png # capture the window
bunx draft mcp tools              # list available automation tools
```

This is the same endpoint test harnesses, development tools, and AI agents use to inspect and drive a running app — see the [MCP guide](/guides/mcp/) and [testing reference](/reference/testing/).

## Where to go next

- [Development](/getting-started/development/) — dev shell details, runtimes, engine repo layout
- [ECS Guide](/guides/ecs/) — components, systems, queries, change detection
- [Rendering Guide](/guides/rendering/) — the WebGPU pipeline and materials
- [Desktop Applications](/guides/desktop-apps/) — menus, trays, dialogs, window controls
- [Packaging & Distribution](/guides/packaging/) — ship your app as a standalone binary
