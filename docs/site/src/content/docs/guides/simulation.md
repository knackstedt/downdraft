---
title: Simulation
description: The sim worker — createSimWorker, SimWorkerHost, the fixed-step tick loop, deterministic mode, and SAB interaction
---

DownDraft runs the simulation in a dedicated worker thread, isolated from
the renderer. State crosses the thread boundary zero-copy through
SharedArrayBuffer channels; control and events cross it through a small RPC
layer. This guide covers the two halves you write — the worker entry and
the main-thread host — and how the `AppModule` ties them together.

## Overview: two halves, one worker

```
main thread (renderer)                worker thread (sim)
─────────────────────                 ────────────────────
MyWorkerHost                          createSimWorker({
  extends SimWorkerHost  ── RPC ──▶     fixedDt: 1/60,
  · pause/resume/step                   onInit(sab, control, ...),
  · writeInput(...)      ── SAB ──▶     onTick(dt, ctx) { ... },
  ◀── events ──          emit()       })
```

- The **worker entry** is a self-contained script that calls
  `createSimWorker()` — it owns the world state and the tick loop.
- The **host** is a main-thread class extending `SimWorkerHost` — it spawns
  the worker, writes input into shared memory, and exposes control methods
  to the app.

## The worker entry: createSimWorker

```ts
// src/worker/my-worker.ts
import { createSimWorker } from "@downdraft/engine";

createSimWorker({
  fixedDt: 1 / 60,
  seed: 12345,

  onInit(sab, control, config) {
    // Build the world, create SAB writers/readers, read input views.
    // `config` is whatever the host's init RPC forwarded.
  },

  onTick(dt, ctx) {
    // One fixed simulation step. dt is always `fixedDt` in seconds.
    // ctx: { tickCount, frameCount, fps, rng }
    const vx = ctx.rng() - 0.5;   // deterministic randomness
    // ...advance the world, write results into the SAB...
  },

  onAfterTicks(ctx) {
    // Runs once per frame after all catch-up ticks — the right place for
    // once-per-frame SAB publishing instead of per-tick writes.
  },

  onShutdown() { /* release resources */ },

  extraApi: {
    // App-specific RPC verbs beyond the standard set, callable
    // through the host's typed proxy:
    respawn: (playerId: number) => { /* ... */ },
  },
});
```

`createSimWorker` enforces the standard worker API shape — the host can
rely on all of this existing:

- `init` / `pause` / `resume` / `shutdown` / `setSpeed` / `step` / `getStats`
- a fixed-step accumulator loop: wall time accumulates and drains in
  `fixedDt` increments, capped at `maxStepsPerFrame` (default 5) per
  iteration so a stall can't death-spiral
- `setSpeed(multiplier)` time scaling (clampable with `minSpeed`/`maxSpeed`)
- `step()` single-stepping while paused
- `getStats()` → `{ fps, tick, frame, tickMs }`
- error recovery (a throwing tick is logged and retried after 100 ms)
- `startPaused: true` option — the loop waits for `resume()` (useful when
  save data must load before simulation starts)

Worker-side, `onInit` receives a `control` object with `pause()`,
`resume()`, `setSpeed()`, `setSeed()`, `withLoopStopped(fn)` (safe
teardown/recreate of resources the tick loop uses), and `events` — the
emitter for renderer-bound messages:

```ts
control.events.emit("player_died", { playerId, cause });
```

## Deterministic mode and ctx.rng

Simulation code must be deterministic-reproducible: test harnesses run with
`DOWNDRAFT_DETERMINISTIC=1` and expect identical runs.

- Use **`ctx.rng`** (mulberry32) for all randomness in sim code — never
  `Math.random()`. Seed it with `createSimWorker({ seed })` or, when the
  seed only becomes known inside `onInit` (e.g. from the sim config),
  `control.setSeed(seed)`. During `onInit`, pass `control.getRng()` to
  stochastic engine systems/libraries (`WeatherSystem`, `HazardSystem`,
  particle systems, and visual FX when deterministic replay visuals matter);
  the closure remains valid across later `setSeed()` calls. When initializing
  a `LibraryHost` in the worker, pass that closure as `LibrarySimContext.rng`;
  descriptors such as `WeatherLib` use it for their internal systems.
- In deterministic mode `Math.random` is trapped: calls draw from the same
  seeded stream *and log a warning once per callsite*, so stray entropy is
  both reproducible and visible as a migration target.
- Deterministic mode is auto-detected from
  `__DOWNDRAFT_DETERMINISTIC__`/`process.env.DOWNDRAFT_DETERMINISTIC`;
  pass `deterministic: true|false` to force it.
- Don't use `Date.now()` for simulation decisions — derive time from
  `ctx.tickCount * dt`.

## The host: SimWorkerHost

```ts
// src/main/my-worker-host.ts
import { SimWorkerHost, allocateSimBuffer } from "@downdraft/engine";
import type { SimWorkerControlApi } from "@downdraft/engine";

interface MyApi extends SimWorkerControlApi {
  init(sab: SharedArrayBuffer, config: unknown): Promise<void>;
  respawn(playerId: number): Promise<void>;
}

export class MyWorkerHost extends SimWorkerHost<MyApi> {
  constructor() {
    super(allocateSimBuffer());
  }

  // REQUIRED — Vite static analysis needs the inline pattern verbatim:
  protected createWorker(): Worker {
    return new Worker(new URL("../worker/my-worker.ts", import.meta.url), { type: "module" });
  }

  protected async onInit(): Promise<void> {
    await this.getProxy()!.proxy.init(this.getSimBuffer(), { seed: 12345 });
  }

  // App-specific verbs ride the typed proxy:
  async respawn(playerId: number) {
    await this.apiCall((api) => api.respawn(playerId));
  }
}
```

The host gives you:

- `pause()` / `resume()` / `step()` / `setSpeed(n)` — fire-and-forget control
- `getStats()` → `{ fps, tick, frame, tickMs } | null`
- `writeInput(field, value)` / `writeInputF32(field, value)` — input writes
  into the SAB input region (after `setInputWriter(...)`)
- `onSimEvent(kind, cb)` subscriptions (`"*"` for all events) and
  `subscribeEvents(cb)` for the `{ kind, data }` stream
- `apiCall(fn)` / `apiSend(fn)` — null-safe wrappers over the typed RPC
  proxy for your `extraApi` verbs
- the save verbs (`save`/`load`/`captureState`/`restoreFromState`/
  `initSaveStore`) when the worker was created with the `save:` option —
  see [Saves](/guides/saves/)
- `stop()`/shutdown, hot-reload plumbing, SAB-polyfill sync for hosts
  without real SharedArrayBuffer

> **Vite constraint:** `createWorker()` must contain the literal
> `new Worker(new URL("./x-worker.ts", import.meta.url), { type: "module" })`
> expression — it cannot be hoisted into a helper or variable. Vite's
> static analysis rewrites only that exact shape; anything else emits a
> broken worker in production builds.

`EntitySimWorkerHost` (`@downdraft/engine`) is a further specialization for
entity-style sims: it allocates the standard sim + input buffers
(`allocateSimBuffer()`/`allocateInputBuffer()`), forwards `extraBuffers` to
the init RPC, and registers with the dev shell for transparent sim
hot-swap. Use it when your sim fits the entity channel layout;
`SimWorkerHost` directly when it doesn't.

## Wiring into the AppModule

The usual path is the `sim` factory:

```ts
export const appModule: AppModule<MyWorkerHost> = {
  renderer: (surface) => new AppRenderer(surface),
  sim: () => new MyWorkerHost(),
  simConfig: { seed: 12345 },
  events: {
    player_died: (data, ctx) => { /* typed by your events */ },
  },
  // ...
};
```

`startApp()` spawns the worker, captures `getSimBuffer()`/`getInputBuffer()`
into `ctx.simSAB`/`ctx.inputSAB` (plus `getExtraBuffers()` into
`ctx.extraBuffers`), starts it after renderer init, and routes every worker
event through the declarative `events` map. Kinds you consume outside the
map (e.g. a session layer subscribing via `onSimEvent` directly) should be
listed in `silentEvents` to suppress the dev-mode "unhandled event"
warning; engine-emitted kinds (`ready`, `saved`, `loaded`, `error`) are
always exempt.

### Renderer-owned workers: simFromRenderer

Some renderers spawn and start their sim worker internally during
`renderer.init()` (the renderer owns GPU-sharing setup for the worker).
Declare `simFromRenderer` **instead of** `sim`:

```ts
export const appModule: AppModule<MyWorkerHost> = {
  renderer: (surface) => new AppRenderer(surface),
  simFromRenderer: (r) => r.getWorkerHost() as MyWorkerHost | undefined,
  events: { /* same routing */ },
};
```

The host is resolved after renderer init, exposed as `ctx.sim`, and wired
into `events` routing exactly like a factory-created worker — but
`startApp()` never calls `start()` on it; the renderer owns the lifecycle.
`SimWorkerHost` subclasses satisfy the contract directly through
`subscribeEvents` — never write a no-op `SimWorker` adapter.

## SAB interaction

The sim SAB is the zero-copy state channel: the sim writes, the renderer
reads, no postMessage in the hot path.

- `allocateSimBuffer()`/`allocateInputBuffer()` create the standard
  channels (`SimChannel`/`InputChannel` layouts); libraries and apps can
  add their own `defineChannel` layouts in `extraBuffers`.
- Each channel carries a sequence counter in its header. The writer bumps
  it with `Atomics` when publishing; readers poll `hasChanged(lastSeen)`
  and skip unchanged channels entirely. See
  [SAB Communication](/architecture/sab-communication/) for the memory
  model — single-writer-per-region is a hard rule.
- **Input flows the opposite direction**: the renderer writes input state
  into the input region each frame (`writeInput`/`writeInputF32` or direct
  typed-array views), and the sim reads it inside `onTick`. See
  [Input](/guides/input/).
- High-frequency events that don't fit shared memory (discrete occurrences:
  deaths, pickups, errors) go over `control.events.emit()` → the `events`
  map — postMessage, not SAB.

On hosts without real SharedArrayBuffer, the engine's SAB polyfill syncs
declared regions over postMessage automatically — declare regions with
`onSyncConfig`/`onSyncFastRegions` in `createSimWorker` and `getSyncConfig()`
on the host. Sim code doesn't change.

## Pause, speed, and step in practice

```ts
// Store-driven pause menu:
workerHost.pause();
workerHost.resume();

// Time scaling (e.g. fast-forward):
workerHost.setSpeed(4);

// Single-step debugging (paused):
workerHost.step();

// Stats for the HUD:
const stats = await workerHost.getStats();  // { fps, tick, frame, tickMs }
```

`setSpeed` rescales how much wall time the accumulator credits per frame —
the fixed `dt` inside `onTick` never changes, so simulation behavior is
identical at any speed; only the tick rate varies.
