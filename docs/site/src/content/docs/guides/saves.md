---
title: Saves & Persistence
description: Save stores, the AppModule save config, createSaveSystem/createGridSaveSystem, worker save verbs, and autosave
---

DownDraft's persistence is layered. Most apps need only the first layer;
the lower layers exist for apps whose state doesn't fit the standard shape.

| Layer | API | Use when |
|---|---|---|
| Declarative | `AppModule.save` + `ctx.save`/`ctx.load` | Standard sim-worker or renderer-only apps — autosave is wired for you |
| Lifecycle facade | `createSaveSystem` / `createGridSaveSystem` (`@downdraft/engine`) | Apps that manage named save slots with thumbnails and binary blobs |
| Stores | `createDefaultSaveStore`, `createSaveStore`, `FileSaveStore`, `DirectorySaveStore` | Custom backends, worker-owned persistence |
| Timers | `AutosaveManager` (`@downdraft/engine/libraries/persistence`) | Interval autosave outside the AppModule wiring |

## The declarative path: AppModule.save

```ts
export const appModule: AppModule<MyWorkerHost> = {
  // ...
  save: {
    engineVersion: "0.1.0",
    componentName: "sandbox",   // the SaveState.components key holding your blob
    slotName: "autosave",       // default
    intervalMs: 3000,           // default
    maxGenerations: 3,          // default
  },
  onReady: async (ctx) => {
    await ctx.save!("manual-1");        // manual save through the resolved backend
    const state = await ctx.load!("manual-1");
  },
};
```

With `save` declared, `startApp()`:

1. Resolves the save store via `createSaveStore` — `"host"` mode when the
   native host exposes its typed store (the default on native: disk-backed
   `FileSaveStore` under the app's config dir, stable across sessions);
   `"worker"` mode when the sim worker owns persistence itself.
2. Wires the autosave interval (skipped in deterministic/test mode).
3. Exposes `ctx.save(slot)` / `ctx.load(slot)` — **always use these for
   manual saves**, not `sim.save()` directly: the worker's `save()` only
   serializes state; nothing forwards it to disk in host mode.

`componentName` matters: it tells the load path which entry of
`SaveState.components` carries your app's data blob. Without it, load
guesses "the first object-valued component" — wrong as soon as a save has
several (a renderer-metadata component, a second system). A single-component
save unwraps to its `data` payload; a multi-component save forwards the
whole map and the worker's restore selects the sections it owns.

## The worker side: createSimWorker save verbs

For the serialization half, declare the `save` option in
`createSimWorker()`:

```ts
createSimWorker({
  fixedDt: 1 / 60,
  // ...
  save: {
    componentName: "sandbox",
    capture: () => serializeWorld(),          // → JSON-expressible payload
    captureBlobs: () => ({ grid: gridBytes }), // binary payloads (typed arrays)
    restore: (data, blobs) => deserializeWorld(data, blobs),
    meta: (data) => ({ entityCount: countEntities() }),
  },
});
```

This exposes `save`/`load`/`captureState`/`restoreFromState`/
`initSaveStore` on the worker's RPC API, which `SimWorkerHost` wraps with
null-safe methods. `capture()` runs with no interleaving tick;
`restore()` runs with the loop stopped. Omit `capture` for push-model apps
where the renderer captures state itself (e.g. reads the SAB) and only
pushes data in on load.

A worker can alternatively **own** its store: pass
`save.createStore: (o) => new DirectorySaveStore(o)` and the worker
persists in-process (no host round-trip) — declare `save.mode: "worker"`
on the module so the main thread doesn't double-write.

## createSaveSystem / createGridSaveSystem

Apps with a save-slot UI (named saves, thumbnails, list/delete) use the
lifecycle facade instead of hand-rolling it:

```ts
import { createSaveSystem } from "@downdraft/engine";
import { createDefaultSaveStore } from "@downdraft/engine/app/main";

const saves = createSaveSystem({
  createStore: () => createDefaultSaveStore(ENGINE_VERSION),
  autosaveSlot: "autosave",

  // schema mapping — the app owns these four functions:
  buildState: (meta) => ({ components: { sandbox: { v: 1, data: meta.state } }, meta: { /* SaveMeta */ } }),
  buildBlobs: (meta) => ({ grid: meta.gridBytes }),
  parseEntry: (state, blobs) => parseWorld(state, blobs),   // null = invalid
  extractListMeta: (state) => ({ playtime: readPlaytime(state) }),

  // lifecycle:
  snapshot: () => captureWorld(),          // null skips this autosave tick
  restore: (entry) => applyWorld(entry),
  deterministic: ctx.deterministic,        // skips autosave writes + interval
});

// in onReady:
await saves.start();   // restores the autosave (returns the entry or null), starts the interval
// in onDispose:
saves.stop();
```

The facade API:

- `saveApp(name, thumbnail, meta)` — write a named slot with a JPEG
  thumbnail + properties; returns `{ id, timestamp }`
- `loadApp(id)` / `loadAndRestore(id)` — load, or load + apply via `restore`
- `listSaves()` — all slots except the autosave, with thumbnails
- `deleteSave(id)`
- `autosave(meta)` / `loadAutosave()`
- `start()` / `stop()` / `running` — the interval lifecycle
- `getStore()` — the underlying `ISaveStore` for anything custom

`createGridSaveSystem` is the same factory minus the lifecycle — store
CRUD only. `enrichEntry` post-processes loaded entries with slot metadata
(id, properties, thumbnail) so `parseEntry` can stay schema-pure.

## Stores

`createDefaultSaveStore(engineVersion)` (`@downdraft/engine/app/main`) is
the right default: the host's typed store when present, a node-fs-backed
`DirectorySaveStore` otherwise. For explicit control use
`createSaveStore({ mode, bridge })` — modes `"host"` (native disk store;
throws if the host exposes none), `"worker"` (null store — the worker owns
persistence), `"auto"` (host store, else a JSON-bridge fallback for
headless/test hosts).

The stores themselves live in `@downdraft/engine/libraries/persistence`:

- `FileSaveStore` — writes under a `node:fs` directory (what the native
  host uses).
- `DirectorySaveStore` — writes under a FileSystemDirectoryHandle
  (node-fs-backed everywhere on native); the worker-owned option.

Both implement `ISaveStore`: versioned, compressed slots with generation
history, thumbnails, properties, binary blobs, and schema-versioned
component sections (`{ v, data }`) for migrations.

## AutosaveManager

For autosave outside the AppModule/save-system wiring (renderer-side state,
custom triggers):

```ts
import { AutosaveManager } from "@downdraft/engine/libraries/persistence";

const autosave = new AutosaveManager({
  save: async () => { await store.save("autosave", buildState()); },
  shouldSave: () => !paused && worldDirty,   // cheap skip predicate
  intervalMs: 3000,
  deterministic: ctx.deterministic,           // disables entirely
});
autosave.start();
autosave.onSaved(() => flashSaveIndicator());
// on exit — always persists, waiting out any in-flight save:
await autosave.saveNow();
autosave.stop();
```

Saves never overlap — a tick that arrives while one is in flight is
skipped, and `saveNow()` waits for the in-flight write so the latest state
lands.
