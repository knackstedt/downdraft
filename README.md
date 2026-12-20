# DownDraft Engine

DownDraft is a TypeScript-first app engine for building native desktop and Android applications with WebGPU. Apps run in a single native process: winit owns the window, wgpu drives the GPU, and Bun, Node, or Deno executes your TypeScript. Rust libraries provide the platform, physics, audio, and rasterization hot paths over FFI.

There is no Electron shell, no bundled Chromium requirement, and no renderer/preload IPC boundary. Your application code calls the platform directly.

## What you get

- **Deferred WebGPU rendering** — G-buffer, shadows, post-processing, dynamic lighting, and a Bevy-style render graph with automatic resource aliasing.
- **A real application runtime** — native windows, menus, tray integration, dialogs, settings, file-system persistence, screenshots, input, and desktop packaging.
- **Archetype ECS and worker simulation** — the simulation runs in a dedicated worker and communicates with the renderer through `SharedArrayBuffer` rather than serialized messages.
- **Batteries-included systems** — physics (Rapier3D), audio playback and mixing (Kira), skeletal animation, particle systems, models, terrain, water, networking, saves, and camera/movement modules as opt-in libraries.
- **HTML/CSS UI without a browser shell** — the `html-ui` module rasterizes HTML/CSS in a worker and composites it as native textures. Heavier embedding tiers are available explicitly through native OSR and optional webview modules.
- **Native packaging** — `draft release` produces desktop executables and Linux packages, plus a genuinely native Android port using winit+wgpu and embedded Node rather than a WebView.
- **Automation and debugging** — an in-process MCP endpoint lets tests, tools, and AI agents inspect state, inject input, capture screenshots, and drive a running app. It is a workflow feature, not a requirement.

## Why choose it?

DownDraft sits between a renderer and a traditional game/application engine:

| Alternative | What DownDraft does differently |
| --- | --- |
| **Electron or webview shells** | Ships one native process instead of a browser runtime. Windowing, persistence, screenshots, and platform integration are direct calls rather than IPC across a renderer boundary. |
| **Three.js / Babylon.js** | Those are renderers. DownDraft also supplies the application shell, ECS, simulation worker architecture, save system, input, UI composition, devtools, packaging, and native platform integration. |
| **Bevy** | Similar concepts (archetype ECS and render graph), but application logic is TypeScript and runs in an isolated worker. You trade Bevy's maturity and Rust-native parallelism for npm compatibility, fast iteration, and no compile step for app code. |
| **Unity / Godot** | No editor-first lock-in. Apps are ordinary npm projects, behavior is code, and the engine is a versioned dependency you can read and patch. DownDraft is much younger and has a smaller ecosystem. |

DownDraft is `0.x` software. Choose it because you want a code-first TypeScript engine with native output, not because you need a mature ecosystem or stable API guarantees.

## Prerequisites

- **Bun** for dependency installation, scripts, and the default runtime host.
- A Linux, macOS, or Windows machine with a graphical session for interactive development.
- A Vulkan/Metal/D3D12-capable GPU is recommended. SwiftShader/lavapipe software rendering is available for CI and headless verification.
- Rust is **not** required to consume prebuilt packages. It is required only when modifying the native crates.

## Create an app

```bash
bunx @downdraft/cli new my-app --template full
cd my-app
bun install
bunx draft dev
```

`draft dev` opens a native window with tiered hot-module reloading. Press **F12** to toggle the GPU-rendered devtools overlay.

The application entry point is deliberately small:

```ts
// src/native-entry.ts
import { runNativeAppModule } from "@downdraft/platform-native";
import { appModule } from "./app-module";

await runNativeAppModule(appModule, {
  title: "My App",
  appId: "downdraft-my-app",
});
```

`appId` is required: it scopes the app's user-data directory, saves, caches, window identity, and optional single-instance behavior.

When the app is ready to ship:

```bash
bunx draft release
```

See the [packaging guide](https://downdraft.dev/guides/packaging/) for runtime, format, Android, and artifact options.

## Develop the engine itself

Engine development happens in this repository; apps are separate repositories that consume `@downdraft/*` packages.

```bash
git clone https://github.com/knackstedt/downdraft.git
cd downdraft
bun install

bun run test          # unit/integration suite with the required isolation flags
bun run tsc           # typecheck engine and fixtures
bun run lint          # oxlint
bun run draft:test    # packaging-smoke end-to-end test
```

The `dev/apps/` directory contains tracked fixtures and acceptance applications. External app clones can be placed under the gitignored `games/` directory for local development. See [`development.md`](./development.md) for the complete setup, native-build instructions, and linking workflow.

## Documentation

| Topic | Documentation |
| --- | --- |
| Getting started | [Introduction](https://downdraft.dev/getting-started/introduction/) · [Installation](https://downdraft.dev/getting-started/installation/) · [Your first app](https://downdraft.dev/getting-started/first-app/) |
| Application guides | [App modules](https://downdraft.dev/guides/app-modules/) · [Simulation](https://downdraft.dev/guides/simulation/) · [Input](https://downdraft.dev/guides/input/) · [Saves](https://downdraft.dev/guides/saves/) · [HTML/CSS UI](https://downdraft.dev/guides/html-ui/) |
| Engine systems | [ECS](https://downdraft.dev/guides/ecs/) · [Rendering](https://downdraft.dev/guides/rendering/) · [Physics](https://downdraft.dev/guides/physics/) · [Animation](https://downdraft.dev/guides/animation/) · [Audio](https://downdraft.dev/guides/audio/) |
| Distribution | [Desktop apps](https://downdraft.dev/guides/desktop-apps/) · [Packaging](https://downdraft.dev/guides/packaging/) · [Native Rust modules](https://downdraft.dev/guides/native-modules/) |
| Architecture | [Process model](https://downdraft.dev/architecture/process-model/) · [Native platform](https://downdraft.dev/architecture/native-platform/) · [GPU adapter policy](https://downdraft.dev/architecture/gpu-adapter-policy/) · [UI architecture](https://downdraft.dev/architecture/ui-architecture/) |
| Reference | [CLI](https://downdraft.dev/reference/cli/) · [Configuration](https://downdraft.dev/reference/configuration/) · [Packages](https://downdraft.dev/reference/packages/) · [Testing](https://downdraft.dev/reference/testing/) · [Troubleshooting](https://downdraft.dev/reference/troubleshooting/) |

## Project status

DownDraft is in active development. The native runtime is the supported path; the old Electron, Capacitor, pixi, and imui stacks have been removed. Expect breaking changes while the version remains `0.x`. Architecture decisions are recorded in [`docs/adr/`](./docs/adr/), and removals or major migrations are summarized in [`CHANGELOG.md`](./CHANGELOG.md).

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for development setup, verification commands, and conventions. Please report security issues privately using the process in [`SECURITY.md`](./SECURITY.md).

## License

MIT — see [`LICENSE`](./LICENSE). Third-party notices are in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
