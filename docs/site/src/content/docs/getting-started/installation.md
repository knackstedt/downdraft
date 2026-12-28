---
title: Installation
description: Prerequisites and setup — quick start for app developers, plus source-repo setup for engine contributors
---

There are two ways to set up DownDraft, depending on what you're doing:

- **Building an app** — you only need the published npm packages. No engine checkout, no Rust toolchain.
- **Developing the engine itself** — you clone the engine repository. See [Source-repo setup](#source-repo-setup-engine-contributors) below.

## Prerequisites

### Bun

[Bun](https://bun.sh) is the package manager and the **default** JS runtime. Node+tsx and Deno are also supported runtime hosts for apps (`draft dev --runtime=node|deno`), but Bun is required regardless for dependency installation and packaging.

```bash
curl -fsSL https://bun.sh/install | bash
```

### A graphical session

`draft dev` opens a real winit window — on Linux (X11/Wayland), macOS, or Windows. On a headless machine you can still run the e2e tests, or force CPU rendering with `DOWNDRAFT_GPU=swiftshader`.

### Rust (optional)

Rust is only needed to build the engine's native libraries from source. Published packages ship prebuilt binaries, so app developers never need it.

## Quick start (app developers)

Scaffold a new app with the published CLI:

```bash
bunx @downdraft/cli new my-app --template full
cd my-app
bun install
bunx draft dev
```

`bunx draft` resolves the locally installed `draft` binary from `node_modules/.bin`. The scaffolded `package.json` also ships `dev`, `build`, and `release` scripts, so `bun run dev` works too.

This boots the app's `src/native-entry.ts` on the native runtime. You should see a native window rendering rotating cubes and spheres through WebGPU. The unversioned command uses the latest published CLI; because DownDraft packages are released in lockstep, the scaffolded app dependencies are aligned with the CLI that generated them. Omit `--template full` for the minimal no-op skeleton, or pass `physics`, `appmodule`, or `app` for the other starting points.

To run any existing app, the same command works from its directory — `draft` infers the app from the current working directory:

```bash
cd <app-directory>
bunx draft dev
```

## Source-repo setup (engine contributors)

Clone the engine repository and install its workspace dependencies:

```bash
git clone https://github.com/knackstedt/downdraft.git
cd downdraft
bun install
```

The `@downdraft/platform-native` postinstall automatically downloads prebuilt native libraries (`libdowndraft_platform` and friends) from the matching GitHub artifact release — no Rust toolchain required. If the fetch is skipped (offline, missing artifact), run it manually or build from source:

```bash
bun run fetch:native   # in packages/platform-native — download prebuilt cdylibs
bun run build:native   # or build from source — requires cargo + system deps
```

For Rust-side development you need the toolchain plus Linux system deps (`libasound2-dev libudev-dev libwayland-dev libxkbcommon-dev`, `pkg-config`, `python3`). The full setup is documented in `development.md` at the repository root.

### Apps in the engine repo

Apps are separate repositories even when you're working on the engine. By convention they're cloned into the gitignored `games/` directory, but any directory with a `downdraft.config.json` or `src/native-entry.ts` counts as an app:

```bash
mkdir -p games
git clone <app-repo-url> games/my-app
cd games/my-app && bun install
```

The app's `bun install` resolves `@downdraft/*` from npm. To test unpublished engine changes, use `bun link`:

```bash
cd packages/engine && bun link              # register the local package
cd ../../games/my-app && bun link @downdraft/engine
```

Re-link after any `bun install` inside the app. Inside the monorepo, `draft dev` also resolves engine packages from linked TypeScript source by default, so engine edits hot-reload too — pass `--engine-dist` to use the pre-built dist tree instead.

## Verify the installation

The visual smoke test is the quick start itself: rotating cubes and spheres mean the native window, WebGPU device, sim worker, shared-buffer handoff, and render pass all booted. Press **F12** to toggle the devtools overlay. From a second terminal you can also verify typechecking, linting, and automation:

```bash
cd my-app
bun run typecheck
bun run lint
bunx draft mcp screenshot screenshot.png
```

## Next steps

- [Your First App](/getting-started/first-app/) — walk through a scaffolded project
- [Development](/getting-started/development/) — dev shell, HMR tiers, devtools
- [CLI Reference](/reference/cli/) — every `draft` command and flag
