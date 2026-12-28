---
title: Plugins
description: User-authored runtime plugins and mods — formats, capability tiers, manifests, and the CLI
---

DownDraft's plugin system is for **user-authored** extensions — modders
extending a shipped app — distinct from the compile-time
[module system](/guides/modules/) app developers use. Plugins are
discovered under `<app>/plugins/*/`, described by a `plugin.json` or
`mod.json` manifest, and loaded by a per-thread `PluginHost`
(`@downdraft/engine/plugin`).

An app opts in through its `AppModule`:

```ts
export const appModule: AppModule = {
  // ...
  plugins: {
    workerJs: "own-worker",        // default thread for worker-js plugins
    // permissions: new Set(["events", "state", "tick"]),  // app-level allowlist
    // sources: [...],              // local dirs + remote workshop stores
  },
};
```

`startApp()` constructs the renderer-side `PluginHost`, discovers plugins
from the configured sources, and loads them after renderer init. Sim-thread
plugins are forwarded to the sim worker, which runs its own host.
`ctx.pluginHost.snapshot()` exposes load diagnostics.

## Formats

| Format | Description |
|---|---|
| `worker-js` | JavaScript plugin running in a Web Worker |
| `wasm` | WASM module — always runs in its own worker for crash isolation |
| `quickjs` | Script evaluated in a QuickJS VM (legacy `plugin.json` compat, instruction-budgeted) |
| `asset` | Declarative content pack — no code; assets/maps/physics/shader extensions only |

## Isolation and security model

Only install plugins you trust — the isolation tiers differ substantially:

- **`wasm` and `quickjs`** run inside their respective VM/interpreter with
  no ambient host capabilities beyond the granted permissions — these are
  hard isolation boundaries.
- **`worker-js` is not a security sandbox.** The plugin runs as a worker
  thread in the host JS runtime (Bun/Node/Deno). The engine strips or traps
  dangerous globals on a best-effort basis and gates engine APIs behind the
  manifest permissions, but plugin code can still `import` runtime builtins
  (`node:fs`, FFI, network) unless the host runtime itself is launched with
  restrictions (e.g. Deno `--deny-*` flags). Treat `worker-js` plugins like
  any other dependency: they run with the privileges of the app process.
- **Remote workshop packs** fetched via `BlobStore` are content pulled over
  the network — pin trusted stores and treat untrusted remote packs as a
  supply-chain risk, especially when they carry `worker-js` logic.

## Capability tiers, permissions, and threads

Each manifest declares a capability **tier** (`data` / `script` / `native`)
and a target **thread** (`sim` / `renderer` / `own-worker`). The tier
bounds which permissions a plugin may request — `ecs`, `sab`, `gpu`,
`events`, `state`, `tick`, `storage`, `network`, `log`, `physics`,
`assets`. The granted set is the intersection of requested ∩ tier-allowed ∩
the app's own allowlist. WASM plugins are always forced to `own-worker`.

- **sim** — inside the app's sim worker (ECS system/component registration)
- **renderer** — in-process on the main thread (render passes, UI)
- **own-worker** — a dedicated Web Worker spawned per plugin

`mod.json` (scaffolded via `draft mod new`) is the pack-style manifest: an
optional `logic` extension plus declarative `extensions` (assets, maps,
physics, shaders). `plugin.json` is the legacy single-format shape; both
normalize to the same internal model.

## Manifest

```jsonc
// <app>/plugins/my-plugin/plugin.json
{
  "name": "My Plugin",
  "version": "1.0.0",
  "format": "worker-js",
  "tier": "script",
  "thread": "sim",
  "entry": "index.js",
  "permissions": ["ecs"],
  "requires": ["app:weather/state"],
  "dependencies": ["other-plugin@^1.0"]
}
```

The `PluginHost` validates the manifest, resolves permissions, computes a
topological load order from `dependencies`, then invokes the
format-specific loader with a tiered `PluginContext` facade.

## CLI

Run from the app repo (or pass `--app` when managing plugins for another
app):

```bash
draft plugin list                              # discovered plugins/mods
draft plugin new my-plugin --app=my-app        # scaffold plugin.json (default: worker-js)
draft plugin new my-plugin --app=my-app --format=wasm
draft mod new my-mod --app=my-app              # scaffold mod.json (default: asset)
draft mod new my-mod --app=my-app --with assets --with shader-postfx
```

`--with` adds declarative mod extensions (`assets`, `maps`, `physics`,
`shader-postfx`, `shader-material`); repeatable. See the
[CLI reference](/reference/cli/) for the full flag list.

## Internals

The loader pipeline, host-call bridge, sandbox shim, WASM ABI, and workshop
stores are covered in [Plugin Internals](/architecture/plugin-internals/).
