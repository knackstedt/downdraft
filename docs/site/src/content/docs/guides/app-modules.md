---
title: App Modules & Boot
description: The AppModule declaration, native-entry boot, startApp/bootstrapApp, app identity, and lifecycle hooks
---

Every DownDraft app is booted the same way: a declarative `AppModule`
describes the renderer, the optional sim worker, UI, event routing, saves,
and hooks; a thin `src/native-entry.ts` passes it to
`runNativeAppModule()`. This page explains the pieces and how they fit.

## The entry point

```ts
// src/native-entry.ts
import { runNativeAppModule } from "@downdraft/platform-native";
import { appModule } from "./app-module";

await runNativeAppModule(appModule, {
  title: "My App",
  appId: "downdraft-my-app",
});
```

`runNativeAppModule(module, opts)` (`@downdraft/platform-native`) is the
convergence point: it creates the native host — winit window, wgpu device,
the in-process `downdraft` bridge (saves, dialogs, menus, MCP server) — and
then runs the shared **`startApp(module)` bootstrap**.
There is no per-app boot glue: one module declaration runs in dev
(`draft dev`), in packaged binaries, and under the MCP test harness.

The layering is:

| Layer | API | Role |
|---|---|---|
| Host boot | `runNativeAppModule()` | Window + GPU + bridge + close policy + single instance; then delegates to `startApp()` |
| App orchestration | `startApp()` (`@downdraft/engine/app/main`) | Library/plugin wiring, sim worker spawn, event routing, save store, typed `AppContext` |
| Render bootstrap | `bootstrapApp()` | Renderer create/init, render loop, FPS polling, display info, hot-reload dispose, deterministic mode |

Apps essentially never call `bootstrapApp()` directly — it exists for
bespoke hosts that can't use the `AppModule` shape.

## The AppModule

```ts
// src/app-module.ts
import { AppRenderer } from "@downdraft/engine";
import type { AppModule } from "@downdraft/engine/app/main";
import { SimWorkerHost } from "@downdraft/engine";

class MyWorkerHost extends SimWorkerHost {
  // ... see the Simulation guide
}

export const appModule: AppModule = {
  renderer: (surface) => new AppRenderer(surface, { mode: "3d" }),
  sim: () => new MyWorkerHost(),
  simConfig: { seed: 12345 },
  events: {
    player_died: (data, ctx) => { /* sim → renderer message */ },
  },
  save: { engineVersion: "0.1.0" },
  onReady(ctx) {
    // renderer is initialized, sim is started, ctx is fully populated
  },
  onDispose(ctx) {
    // hot-reload teardown
  },
};
```

Two topologies are supported:

- **Sim-worker apps** declare `sim` + `simConfig`. The simulation runs in a
  dedicated worker thread over shared memory; `startApp()` spawns the
  worker, captures its SABs, routes its events, and starts it after the
  renderer initializes. See [Simulation](/guides/simulation/).
- **Renderer-only apps** omit `sim`. Everything lives on the main thread —
  the right shape for desktop tools and UI apps. Declare `saveSource` if
  you want autosave.

A third variant exists for renderers that spawn their own worker
internally during `renderer.init()`: declare
`simFromRenderer: (r) => r.getWorkerHost()` instead of `sim`. The returned
worker host is exposed as `ctx.sim` and wired into `events` routing exactly
like a factory-created one, but the renderer owns its lifecycle —
`startApp()` never calls `start()` on it. Never write a no-op `SimWorker`
adapter class to satisfy the interface; `simFromRenderer` is the mechanism.

### What startApp() wires for you

- Engine library auto-wiring (`libraries: [WaterLib, ...]` — SAB allocation,
  sim systems, renderer passes, DI tokens)
- User-authored plugin loading (`plugins: {...}` — see [Plugins](/guides/plugins/))
- Declarative `events` routing — the sim→renderer message map, replacing
  the hand-written `switch (msg.kind)`
- Save store initialization + `ctx.save`/`ctx.load` helpers + the autosave
  interval (see [Saves](/guides/saves/))
- The declarative UI handle (`ui: (ctx) => ...`, started before `onReady`,
  disposed on hot-reload)
- MCP tool registration (`mcp: (ctx) => ...`)
- FPS polling (`onFpsUpdate`), display info (`onDisplayInfo`), deterministic
  mode (`onDeterministic`), hot-reload dispose (`onDispose`)

### Lifecycle order

Within one boot, hooks fire in this order:

1. `onBeforeInit(ctx)` — renderer exists but is not initialized.
2. `onInit(ctx)` — default: `renderer.init()`. Override to customize (if
   you do, your `onInit` also owns sim start; otherwise `startApp()` starts
   the sim in parallel with renderer init).
3. `onSimStart(ctx)` — optional replacement for the default sim start.
4. `ui` handle created + started.
5. `onReady(ctx)` — the main wiring hook: everything is up.
6. running — `onFpsUpdate` / `onDisplayInfo` fire periodically.
7. `onDispose(ctx)` — dev hot-reload teardown (mirrored by `ui.dispose()`).

`AppContext` carries typed references — `renderer`, `surface`, `sim`,
`simSAB`, `inputSAB`, `extraBuffers`, `saveStore`, `save`/`load`, `bridge`
(the `downdraft` host object), `deterministic`, `isDev`, `libraryHost`,
`pluginHost`, `ui` — so hooks never need module-scope `let` plumbing.
`ctx.sim` is typed from your `AppModule<Sim>` generic parameter.

## App identity: appId and desktopAppId

`appId` is **required** and scopes everything per-app:

```ts
await runNativeAppModule(appModule, {
  title: "My App",
  appId: "downdraft-my-app",          // storage identity — pick once, keep stable
  desktopAppId: "com.example.myapp",  // optional Linux desktop-file identity
});
```

- **`appId`** resolves the per-app userData/config/data/cache directories
  (saves, settings, import cache, window state, the single-instance lock).
  It is a storage root — changing it orphans existing user data, so treat
  it as permanent.
- **`desktopAppId`** is the windowing identity instead (Linux Wayland
  `app_id` / X11 `WM_CLASS`). It defaults to `appId`. Set it when the
  packaged `.desktop` file id differs from the storage id — desktop ids
  follow reverse-DNS packaging conventions and have different migration
  constraints than storage roots. When you set it, pass the same value to
  `runNativeAppModule`, mirror it in `native.desktopAppId` in
  `downdraft.config.json` (so the dev shell's early window boot matches),
  and use it as `build.appId` in `package.json` so the packaged desktop
  entry, the running window, and the compositor's icon grouping all line
  up. See [Packaging](/guides/packaging/).

## Close policy and lifecycle

```ts
await runNativeAppModule(appModule, {
  // ...
  closePolicy: "explicit",
  onCloseRequest: async (win) => {
    return await confirmDiscardChanges();  // false = veto, window stays mapped
  },
});
```

- `closePolicy: "lastWindow"` (default) — an accepted close quits the
  process. `"explicit"` — closing only *hides* the window; the process
  stays alive until the app calls `downdraft.quit()` (tray-resident apps).
- `onCloseRequest(win)` — a sync or async veto hook; returning `false`
  keeps the window mapped. Under the hood it arms the native close
  intercept and the window emits a cancelable `"closerequest"` event — an
  app-side listener calling `preventDefault()` always wins over the policy
  default.

## Single instance

Single-instance mode is opt-in per app:

```ts
await runNativeAppModule(appModule, {
  // ...
  singleInstance: true,
  focusOnSecondInstance: true,   // default
});
```

With it, the primary instance creates `<configDir>/singleton.lock`; a
second launch forwards `{ argv, cwd }` to the primary over the instance
socket and exits immediately. The default reaction raises, unhides, and
focuses the primary window (`focusOnSecondInstance: false` opts out);
handle file-open-on-relaunch yourself with
`downdraft.onSecondInstance(({ argv, cwd }) => ...)`.
`DOWNDRAFT_MULTI_INSTANCE=1` and deterministic test mode bypass the lock.
Without the opt-in, every launch is independent even when it shares an
appId.

## downdraft.config.json

The config file is the **dev-time mirror** of the boot options — the dev
shell reads it before your entry even evaluates, so the window/appId exist
while the entry graph is still transforming:

```jsonc
{
  "name": "my-app",
  "version": "0.1.0",
  "native": {
    "appId": "downdraft-my-app",
    "title": "My App",
    "desktopAppId": "com.example.myapp",
    "singleInstance": true,
    "width": 1280,
    "height": 720
  },
  "gpu": { "mode": "performance" },   // or "stability" for UI apps
  "webui": { "backend": "auto" },      // heavyweight web tier — see the html-ui guide
  "runtime": "bun"                     // default JS runtime for draft dev / release
}
```

Keep `native.appId`/`title`/`desktopAppId`/`singleInstance` in sync with
the `runNativeAppModule()` options — the config copy lets the dev shell's
early host boot and lock with the same identity your entry will ask for.
The `gpu` block selects the adapter policy (`"performance"` =
hardware-only for apps; `"stability"` = graceful degradation chain for
desktop apps). `draft dev`/`draft release` also read `runtime` and
`webui.backend` here when their flags are absent.

A directory is recognized as an app when it has `downdraft.config.json` or
`src/native-entry.ts` — the CLI walks up from the cwd to find one.

## Where sim and renderer fit

- The **renderer** is created from the host `RenderSurface` by your
  `renderer` factory. `AppRenderer` (`@downdraft/engine`) is the standard
  implementation — frame graph, viewports, renderer-module host, GPU
  passes, damage-driven rendering.
- The **sim** is a worker-thread simulation you write with
  `createSimWorker()`, controlled from the main thread through a
  `SimWorkerHost` subclass. It owns game state; the renderer reads it
  zero-copy through the shared memory channels (`ctx.simSAB`,
  `ctx.inputSAB`, `ctx.extraBuffers`).

Both are covered in depth in [Simulation](/guides/simulation/) and
[SAB Communication](/architecture/sab-communication/). Input flows the
other way — renderer captures, sim consumes — see [Input](/guides/input/).
