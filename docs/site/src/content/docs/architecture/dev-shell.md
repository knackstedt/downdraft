---
title: Dev Shell & Hot Reload
description: The vite-powered supervisor behind `draft dev` — five HMR tiers, early host, session lifecycle
---

`draft dev` does not run the app directly. It spawns a **dev shell** (`packages/platform-native/src/dev/dev-shell.mjs`) — a plain-ESM supervisor process that embeds Vite as a transform/HMR engine and evaluates the app's `native-entry.ts` inside the same process through Vite's ModuleRunner. There is no browser-facing dev server; Vite is used for its module graph, transforms, and watcher only. See `docs/adr/0002-vite-dev-shell.md` for the decision record.

```
┌────────────────────────────────────────────────────────────────┐
│ draft dev (CLI)                                                │
│  └─ spawns per runtime: dev-shell.mjs                          │
│       ├─ Vite dev server (middlewareMode, ws neutered)         │
│       │    transforms app + engine sources, watches files      │
│       ├─ ModuleRunner — evaluates entry in-process             │
│       │    (shares the shell's globalThis)                     │
│       ├─ early-host.mjs — window + GPU before the entry loads  │
│       ├─ devtools-agent.mjs — injected before app code         │
│       └─ hot channel — classified invalidations → tiers 1–5    │
└────────────────────────────────────────────────────────────────┘
```

## Boot order

1. The CLI resolves the app root and runtime (`--runtime bun|node|deno`, default auto-detect) and spawns the shell with the runtime's own executable so the shell, loader shims, and FFI backend match.
2. The shell reads `downdraft.config.json` and creates the Vite server per `vite-config.mjs` (see below).
3. `devtools-agent.mjs` is imported when `--devtools-agent`/`DD_DEVTOOLS_AGENT=1` — **before** the runner evaluates app code, so its `fetch`/`WebSocket`/`console` wraps cover app modules (the ModuleRunner shares the shell's `globalThis`).
4. The **early host** (`dev/early-host.ts`) boots a slim native slice — window, event-loop pumps, wgpu adapter/device, configured surface, splash — so a window appears and input is live while the (possibly large) entry graph is still transforming. It stashes its parts on `globalThis.__ddEarlyHost` and the entry's eventual `createNativeHost()` **adopts** them exactly once; there is no double device acquisition.
5. The entry import is kicked off **but not awaited** — blocking entries top-level-await their run loop, and awaiting them would deadlock startup.
6. File invalidations flow through the classifier and the tiered hot channel for the rest of the session.

## Vite configuration (`vite-config.mjs`)

The shell's inline config is specialized for this non-browser use:

- **tsconfig paths → Vite aliases**, parsed with a JSONC parser so engine workspace aliases resolve in app graphs.
- **ModuleRunner environment** named `native` — a runnable server environment evaluating modules in-process. `resolve.conditions` prefers the runtime name, then `downdraft-source` (when developing against a source checkout), then `browser`/`module`/`import`/`default`.
- **HMR websocket neutered** — the ws server is attached to an http server that never listens; the shell transports hot messages internally instead of vite's client websocket (there is no browser client).
- **`nativeHmrPlugin`** — classifies each invalidated module into vite-update / sim / host / process tiers (see below).
- **`wgslRawHmrPlugin`** — treats `.wgsl` raw imports as hot-swappable shader updates.
- **`metaDirPlugin` / `metaGlobShimPlugin`** — shims for `import.meta.dir` / `import.meta.glob` semantics the bundlerless graph lacks.
- **Watcher** — `followSymlinks: false` plus an ignore list so linked engine checkouts and artifact directories don't explode the watch set.
- **Externals** — `koffi`, the app's `native.external` config entries, and all engine packages in dist mode.
- **Warmup** — early-host first, then runtime support modules, then the entry, so the critical path transforms overlap the native boot.

## The five HMR tiers

Every invalidation is classified and handled at the lowest tier that can correctly apply it:

| Tier | Trigger | Mechanism |
|---|---|---|
| **T1 module update** | ordinary leaf modules | standard vite `hmr` update through the runner's HMR channel |
| **T2 sim swap** | sim-worker-owned modules (`sim:hot-reload`) | `session.hotReloadSims(preserve)` — the sim worker re-inits in place, preserving opted-in state; window/device/bridge untouched |
| **T3 session restart** | renderer/session modules (`full-reload` remapped) | runtime `saveState` + teardown, supervisor clears `evaluatedModules` and re-imports the entry; window, device, and bridge survive |
| **T4 host restart** | platform-native/window/GPU host modules (`dd:host-restart`) | teardown + `host.destroy()` + `resetHostGlobals` + runner rebuild — the native host itself is reconstructed in-process |
| **T5 process restart** | FFI/ABI/native artifact changes, or wedged lower tiers | exit with `DD_RESTART_EXIT`; the CLI respawns the whole shell |

Why the remap exists: vite's own runner-side `full-reload` handler waits for the entry module to finish evaluating — but blocking entries never finish (they top-level-await the run loop), so a naive `full-reload` deadlocks. `installHotChannelRemap` converts it into a custom event the supervisor handles itself.

### Watchdogs and serialization

- **Generation counter** — `runnerGen` increments per boot; completions from superseded generations are discarded, so a slow re-import can't resurrect a dead session.
- **Serialized reimports** — `enqueue`/`enqueueHostReimport` guarantee one reimport at a time; invalidations arriving mid-restart coalesce instead of interleaving.
- **Ack watchdogs** — `armSessionFallback`/`driveHostFallback` escalate when the runtime doesn't acknowledge: sim swaps that go unanswered for 30s fall back a tier; a teardown wedged for 60s escalates toward process restart. A tier that can't complete cleanly always falls *up* — correctness over reload speed.

## Session tracking

`dev/session-tracker.ts` (exposed to the runtime on `globalThis[SUPERVISOR_KEY]`) is the shell's view into the live session: which workers belong to the session, teardown ordering, `hotReloadSims` orchestration, and save-state handoff. `untrackedTimeout`/`untrackedInterval` exist so runtime infrastructure timers survive session teardown instead of being swept with app timers.

## Host lifecycle in the shell

`createNativeHost()` is shell-aware: on T3 session restarts it reuses the live host rather than rebuilding it; on T4 the old host is destroyed and `resetHostGlobals` clears the singletons so the re-imported entry constructs a fresh one. The early host's window/GPU parts are adopted exactly once at first boot. GPU device loss inside the shell routes through `__ddRequestRestart` as a session restart — much cheaper than a process respawn because window surface and process state survive.

## Practical surface

- `draft dev` flags include `--runtime`, `--devtools-agent`, `--no-hmr`, `--engine-source`/`--engine-dist`, `--native-debug`, `--webui`, and `--verbose`. `--no-hmr` bypasses this shell entirely and spawns the entry directly, optionally with the devtools-agent as a runtime preload.
- Env: `DOWNDRAFT_DEV=1` is set for the session; `DD_RESTART_EXIT` is the shell's restart exit code contract with the CLI; `DD_DEVTOOLS_AGENT` selects/injects the agent.
- Sim-state preservation across T2/T3 uses the app's own save/load path — if `saveState` is lossy, hot reload is lossy in the same way.
