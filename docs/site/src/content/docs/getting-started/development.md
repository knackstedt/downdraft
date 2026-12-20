---
title: Development
description: Dev workflow, build modes, and project structure
---

## Dev Shell

The primary development workflow runs an app on the native runtime:

```bash
cd <app-directory>
draft dev
```

This boots the app's `src/native-entry.ts` entrypoint inside the native dev shell — a JS-runtime process (Bun by default; `--runtime=node|deno` selects Node+tsx or Deno) hosting a winit window and the wgpu device, with an embedded Vite module runner providing tiered HMR (module-level invalidation through full session/host restart). Telemetry, devtools, and the MCP endpoint are enabled in dev mode.

Use `--no-hmr` to spawn the entry directly without the dev shell.

## Build Modes

DownDraft supports three build modes:

| Mode | Use case |
|---|---|
| `dev` | Development with devtools overlay, HMR, and telemetry. Fastest iteration. |
| `debug` | Local verification with debug draw and profiling enabled. |
| `prod` | Optimized production build. No devtools, no debug overhead. |

## Project Structure

```
downdraft/
├── packages/
│   ├── engine/         # The @downdraft/engine package
│   │   ├── core/       # ECS, render, SAB, input, modules, particles, animation, physics, audio
│   │   ├── app/        # Runtime-agnostic app bootstrap (startApp/bootstrapApp)
│   │   ├── mcp/        # Engine-side MCP server (tools, resources, prompts)
│   │   ├── shader-graph/# Material/shader graph compiler
│   │   ├── asset-bake/ # Offline asset baking
│   │   ├── libraries/  # Engine libraries (water, physics, audio, models, ...)
│   │   └── modules/    # Engine modules (devtools, mcp, terrain, camera-controls, ...)
│   ├── cli/            # CLI tool (draft new/dev/debug/release/assets/test)
│   ├── platform-native/# Native runtime host (FFI → Rust cdylib; Bun/Node/Deno)
│   ├── android-shell/  # Android NativeActivity shell (winit loop + embedded libnode)
│   ├── node-mobile/    # libnode build recipe for mobile (patches + overlay)
│   ├── devtools-web/   # Web devtools UI (optional browser backend over loopback HTTP+WS)
│   └── native-*/       # Prebuilt platform binaries per target
├── dev/
│   ├── apps/           # Tracked runnable fixtures + acceptance demos
│   ├── harnesses/      # Manual/browser/runtime test rigs (not app products)
│   └── tools/          # Development generators + utilities
├── games/              # Optional local clones of external app repos (gitignored)
├── tests/              # Automated tests, e2e harnesses, integration specs, fixture data
└── docs/               # Documentation
```

## Building for Production

```bash
# Build for current platform
draft release --app=my-app --target=linux --out=release

# Build for all desktop targets
draft release --app=my-app --target=all --out=release

# Linux .deb + AppImage + Flatpak, node runtime
draft release --app=my-app --target=linux --runtime=node --format=deb,appimage,flatpak
```

`draft release` compiles the app's native entry via `scripts/package-native.mjs` (win/mac: standalone Bun binary) or `scripts/package-desktop.mjs` (linux: `--runtime=bun|node|deno`, `--format=dir|deb|appimage|flatpak`), staging the platform cdylibs, app-native artifacts, and `dd-assets/` beside it. See [Packaging & Distribution](/guides/packaging/).

## DevTools

In dev mode, the docked Blitz devtools UI (toggled with F12) is available with:

- **Scene / SimWorld** — Entity hierarchy tree and component dump
- **Console** — Log stream + CDP `Runtime.consoleAPICalled`/`exceptionThrown`
- **GPU** — Adapter info, buffer sizes, per-pass draw calls and timings
- **Perf Metrics / Perf Recorder** — GC/memory/CPU per thread, frame-time graphs, p50/p95/p99 statistics
- **Provider panels** — Materials, Assets, RenderGraph, Workers, Memory, PostFx, Input, and the `downdraft doctor` module-graph panel
- **Debug draw** — Wireframe, AABBs, gizmos, and scene overlays via `modules/debug`

Devtools render as a Blitz/html-ui document docked in the app window — the same HTML/CSS rasterization path as app UIs, no webviews. An alternative `WebDevtoolsHost` backend can instead serve `packages/devtools-web` over loopback HTTP+WS and open it in a desktop browser.
