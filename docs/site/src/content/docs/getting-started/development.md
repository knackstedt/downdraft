---
title: Development
description: The dev shell, tiered HMR, runtime selection, devtools, and the engine repository layout
---

This page covers the day-to-day development workflow. It applies both to app projects (the common case — your own npm project depending on `@downdraft/*`) and to working inside the engine repository itself.

## The dev shell

The primary workflow runs your app on the native runtime:

```bash
cd <app-directory>
bunx draft dev
```

`draft dev` boots the app's `src/native-entry.ts` inside the **dev shell** — a supervisor process (Bun by default) hosting a winit window and the wgpu device, with an embedded Vite module runner evaluating your code. The window, GPU device, native bridge, and MCP server are created once and survive reloads.

### Tiered HMR

Hot module replacement is on by default — no flags needed. When you save a file, the dev shell classifies the change and applies the lightest sufficient update:

| Tier | Update | What survives |
|---|---|---|
| 1 | Directed module update — Vite propagates the edit through accept boundaries | Everything; no restart at all |
| 2 | Sim worker swap — the worker restarts with the new code | Renderer, window, GPU device |
| 3 | Session restart — the app session saves state, tears down, and re-imports | Window, GPU device, native bridge, MCP server |
| 4 | Host restart — the native host is destroyed and re-created | The process itself |
| 5 | Process restart — the CLI respawns the dev shell | Nothing — a cold boot |

You don't choose tiers; they escalate automatically. Use `--no-hmr` to skip the dev shell entirely and spawn the entry directly — useful when debugging startup itself.

### Choosing a JS runtime

The dev shell can be hosted by any supported runtime:

```bash
bunx draft dev --runtime=node    # Node+tsx
bunx draft dev --runtime=deno    # Deno
```

The default is the `DD_RUNTIME` env var, then `"runtime"` in `downdraft.config.json`, then auto-detection in the order bun → node → deno. Steady-state performance is identical across runtimes — the GPU and the fixed-timestep sim don't depend on the JS host. Run `bunx draft dev --help` for the remaining flags (`--port`, `--entry`, `--native-debug`, `--webui`, ...).

## DevTools

Press **F12** in the app window to toggle the devtools overlay — a GPU-rendered surface from `@downdraft/devtools` drawn on top of your app: console, GPU statistics, performance metrics and profiler, world/scene inspection, network, threads, and sources. While hidden it captures no input and does no GPU work. Set `DOWNDRAFT_DISABLE_DEVTOOLS=1` to disable devtools entirely.

The **standalone viewer** attaches to running apps from outside their window — including multiple targets at once, and apps that crash or hang:

```bash
bunx draft devtools
```

For the richest data (network capture, heap statistics, CPU profiles), launch the app with the devtools agent injected:

```bash
bunx draft dev --devtools-agent
```

The agent is a development-only instrumentation layer — it is never included in `draft release` output. The full architecture is documented in [Native DevTools](/architecture/devtools/).

## MCP automation

In dev mode the app serves an MCP automation endpoint. The CLI can drive a running instance directly — listing instances, calling tools, capturing screenshots:

```bash
bunx draft mcp instances
bunx draft mcp screenshot frame.png
bunx draft mcp call get_world_state '{}'
```

This is the foundation for both the e2e test harness and AI-agent-driven development. See [Testing & Automation](/reference/testing/) and the [MCP guide](/guides/mcp/).

## Build modes

`draft release` accepts `--mode=dev|debug|prod` (default `prod`). Today the
mode primarily controls bundle output: `prod` minifies the compiled
JavaScript, while `dev` and `debug` leave it readable. It does **not**
re-add the dev shell or HMR to a packaged binary, and it is not a telemetry
or devtools feature switch — those are controlled by runtime configuration,
environment variables, and app/module options. `dev` and `debug` currently
have the same bundling effect; keep `debug` for local verification builds
where readable output matters.

`draft debug` is only a diagnostic shell and does not launch the app; use
`draft dev` for interactive debugging and `draft release --mode=debug` for
a readable debug build.

## Packaging

`draft release` compiles the app to a standalone binary and (on Linux) distribution formats like `.deb`, AppImage, and Flatpak:

```bash
bunx draft release --target=linux
```

Targets, formats, runtimes, and bytecode embedding are covered in the [Packaging & Distribution guide](/guides/packaging/); every flag is enumerated in the [CLI reference](/reference/cli/).

## Engine repository layout

This section applies to contributors working in the engine monorepo itself — app projects never see this tree.

```
downdraft/
├── packages/
│   ├── engine/           # @downdraft/engine — core (ECS, render, SAB, input),
│   │                     #   app bootstrap, MCP server, libraries/, modules/
│   ├── platform-native/  # @downdraft/platform-native — native host, FFI → Rust cdylib
│   ├── cli/              # @downdraft/cli — the draft command + project templates
│   ├── devtools/         # @downdraft/devtools — GPU-rendered devtools surface
│   ├── android-shell/    # Android NativeActivity shell (winit loop + embedded libnode)
│   ├── node-mobile/      # libnode build recipe for mobile
│   ├── webui-cef/        # CEF backend for heavyweight web UI embedding
│   └── native-*/         # Prebuilt native binary packages per target triple
├── dev/
│   ├── apps/             # Tracked runnable fixtures + acceptance demos
│   │                     #   (desktop-demo, devtools-target, dui-kit, packaging-smoke, taskboard)
│   ├── harnesses/        # Manual test rigs, not app products
│   │                     #   (component-kit, ui-bakeoff, webui)
│   └── tools/            # Development generators (artifact-atlas, ...)
├── tests/                # Automated tests, e2e harnesses, integration specs, fixtures
├── games/                # Optional local clones of external app repos (gitignored)
└── docs/                 # Documentation, including this site
```

Inside the monorepo, `draft dev` resolves `@downdraft/engine` and `@downdraft/platform-native` from linked TypeScript **source** by default, so engine edits hot-reload into the running app. Outside the monorepo the default is the pre-built `dist/` tree (near-zero transform cost, no engine-file HMR); `--engine-source` / `--engine-dist` override either way.

## Next steps

- [ECS Guide](/guides/ecs/) — the entity component system
- [Modules Guide](/guides/modules/) — feature modules and the module host
- [Native Platform](/architecture/native-platform/) — how the runtime works under the hood
- [CLI Reference](/reference/cli/) — every command and flag
