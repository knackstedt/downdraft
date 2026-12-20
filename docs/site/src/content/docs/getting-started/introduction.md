---
title: Introduction
description: What DownDraft Engine is — a TypeScript app engine on a native winit + wgpu runtime — and what it can do
---

DownDraft Engine is a TypeScript-first app engine built on a **native runtime — winit + wgpu, hosted by Bun, Node+tsx, or Deno** — with Rust native modules for platform, audio, and physics. An app runs as a single process driving a real OS window and the GPU directly: a native application, not a page in an embedded browser. There is no Electron or Chromium shell in the app runtime.

The engine also exposes an in-process automation endpoint (MCP/JSON-RPC). Test harnesses, development tools, and AI agents can use it to inspect live state, inject input, capture screenshots, and drive a running instance; applications remain ordinary TypeScript programs and do not require an agent workflow.

## What can it do?

- **Render** — Deferred WebGPU pipeline with G-Buffer, shadow maps, post-processing, and a render graph with automatic resource aliasing.
- **Simulate** — Archetype-based ECS with change detection, hierarchy, and double-buffered events running in an isolated worker thread over SharedArrayBuffer.
- **Physics** — Pluggable physics abstraction with a Rapier3D backend, multi-realm support, and character controllers.
- **Audio** — Backend-agnostic playback and mixing with a native Kira backend via Rust FFI. Positional-source metadata exists; distance attenuation and mixer effects are still implementation gaps.
- **Animate** — Skeletal animation, GLTF skinning, GPU compute skinning, retargeting, and blend trees.
- **UI** — html-ui: HTML/CSS documents rasterized in a worker and composited onto the GPU surface — no webviews.
- **Network** — WebSocket transport, state replication, and RPCs.
- **DevTools** — A GPU-rendered devtools surface drawn inside the app window as an overlay (toggled with F12), plus a standalone viewer (`draft devtools`) that attaches to running targets from outside: scene tree, console, GPU stats, performance metrics, network, threads, sources, and more.
- **Automation** — In-process MCP endpoint (JSON-RPC over HTTP) for tests, tools, and AI agents.

## Platform support

DownDraft runs on **Linux, macOS, and Windows** — winit for windowing, wgpu translating WebGPU to Vulkan, Metal, or D3D12. A compatible GPU is recommended; a software fallback (SwiftShader) is built in so apps boot reliably even without working GPU drivers, and it serves headless testing. **Android** is supported as a genuinely native port — the same winit+wgpu stack plus an embedded libnode, packaged to an APK via `draft release --target=android` (minSdk 30, no WebView).

## Technologies

| Layer | Technology |
|---|---|
| Runtime | Bun (default) / Node+tsx / Deno + winit (native windowing) |
| Rendering | WebGPU / wgpu (Vulkan, Metal, D3D12) |
| Language | TypeScript (engine + apps), Rust (platform + native modules) |
| Physics | Rapier3D (Rust FFI) |
| Audio | Kira (Rust FFI) |
| Persistence | Host-backed versioned save store |
| UI | html-ui (Blitz HTML/CSS, worker-rasterized) |
| Automation | MCP / JSON-RPC |

## How apps work

Apps are **separate npm projects**, not part of the engine repository. Each one depends on the published `@downdraft/*` packages and boots from a single entry point:

```ts
// src/native-entry.ts
import { runNativeAppModule } from "@downdraft/platform-native";
import { appModule } from "./app-module";

await runNativeAppModule(appModule, {
  title: "My App",
  appId: "downdraft-my-app",
});
```

The `appId` is required — it scopes the per-app userData directory (saves, import cache, window identity) and enables the in-process native bridge. Everything else — the window, the GPU device, the sim worker, saves, MCP, and devtools — is wired up by the engine from your declarative `AppModule`.

## Next steps

- [Installation](/getting-started/installation/) — prerequisites and setup
- [Your First App](/getting-started/first-app/) — scaffold, run, and understand a project
- [Development](/getting-started/development/) — the dev shell, HMR, and project layout

## License

MIT
