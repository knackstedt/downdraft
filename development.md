# Development Setup

This is the canonical setup guide for working on the DownDraft engine repository. If you only want to build an app, start with the [installation guide](https://downdraft.dev/getting-started/installation/) instead — apps are separate npm projects and do not require cloning this repository.

## Prerequisites

Required:

- **git** and **curl**
- **Bun** — package manager, test runner, script runner, and default JavaScript runtime:

  ```bash
  curl -fsSL https://bun.sh/install | bash
  ```

- **A graphical session** for interactive `draft dev` runs. The runtime opens a real winit window over X11/Wayland, macOS, or Windows. For headless verification, use the test suite with software rendering.

Optional:

- **Rust/cargo** — only required when changing crates under `packages/*/native*/`, when a prebuilt native artifact is unavailable, or when cross-compiling. The repository pins the toolchain in `rust-toolchain.toml`.
- Linux native-build dependencies:

  ```bash
  sudo apt-get install build-essential pkg-config python3 \
    libasound2-dev libudev-dev libwayland-dev libxkbcommon-dev
  ```

## 1. Clone and install

```bash
git clone https://github.com/knackstedt/downdraft.git
cd downdraft
bun install
```

The `@downdraft/platform-native` install step downloads the SHA-256-verified prebuilt native libraries for your platform from the matching `native-v<version>` GitHub release. If the download is unavailable or you need local Rust changes:

```bash
# Retry the prebuilt fetch
cd packages/platform-native
bun run fetch:native

# Or build every native crate from source, from the repository root
bun run build:native

# Build one crate or a non-host target
node scripts/build-native.mjs --pkg=downdraft-platform --debug
node scripts/build-native.mjs --target=x86_64-pc-windows-msvc
```

Locally built libraries are staged in each crate's `dist/` directory and take precedence over downloaded artifacts on the next launch.

## 2. Repository layout

```text
packages/
  engine/             @downdraft/engine — ECS, renderer, app bootstrap, libraries, modules
  cli/                @downdraft/cli — the draft command
  platform-native/    native runtime host and Rust platform cdylib
  devtools/           GPU-rendered devtools surface
  android-shell/      native Android shell
  node-mobile/        embedded-libnode recipe for mobile
  native-*/           per-platform prebuilt binary packages
dev/
  apps/               tracked runnable fixtures and acceptance apps
  harnesses/          manual non-app harnesses
  tools/              development generators and utilities
tests/                automated integration/e2e tests and fixtures
docs/site/            Astro Starlight documentation site
games/                optional local app clones (gitignored; not required)
```

`dev/apps/desktop-demo` is the reference desktop fixture. `dev/apps/packaging-smoke` is the packaging acceptance fixture. Apps external to this repository consume published `@downdraft/*` packages and are not committed here.

## 3. Run a fixture

```bash
cd dev/apps/desktop-demo
bun run dev
```

Useful variations:

```bash
bunx draft dev --runtime=node  # Node+tsx host
bunx draft dev --runtime=deno  # Deno host
bunx draft dev --no-hmr        # direct entry boot without the dev shell
bunx draft dev --devtools-agent # inject the CDP/devtools agent
bunx draft devtools            # standalone devtools viewer
```

A successful boot installs the GPU/image/asset/DOM bindings, acquires a swapchain, initializes the renderer, and registers the MCP automation endpoint. Press **F12** for the embedded devtools overlay.

## 4. Work with an external app checkout

By convention, external app repositories can be cloned under the gitignored `games/` directory:

```bash
mkdir -p games
git clone <app-repository-url> games/my-app
cd games/my-app
bun install
bunx draft dev
```

A directory is treated as an app when it contains `downdraft.config.json` or `src/native-entry.ts`.

Published apps resolve `@downdraft/*` from npm. To test unpublished engine changes, link the package you are changing:

```bash
cd packages/engine
bun link

cd ../../games/my-app
bun link @downdraft/engine
```

Re-run the app-side `bun link @downdraft/<pkg>` after any app-level `bun install`, because installing dependencies can replace links with npm copies. Repeat the link pair for `@downdraft/platform-native`, `@downdraft/cli`, or other packages when needed.

## 5. Verify changes

```bash
bun run test       # unit/integration suite with required isolation + source conditions
bun run tsc        # engine and tracked fixture typechecks
bun run tsc:e2e    # e2e spec typecheck
bun run lint       # oxlint
```

End-to-end smoke tests:

```bash
# Software rendering; suitable for CI/headless machines
bun run draft:test -- --renderer=cpu

# Hardware GPU
bun run draft:test -- --renderer=gpu

# Show the window while debugging
bun run draft:test -- --headed
```

Rust-side validation:

```bash
cargo check --manifest-path packages/platform-native/native-rs/Cargo.toml
```

Do not use plain `bun test` for the full suite: the root `test` script supplies required flags such as `--isolate` and `--conditions=downdraft-source`.

## 6. Documentation site

```bash
cd docs/site
bun install
bun run dev       # local documentation server
bun run build     # production build / validation
```

Sidebar entries are explicit in `docs/site/astro.config.mjs`; add new pages there when creating documentation.

## Troubleshooting

- **`draft` is not found** — run commands through `bun run` in a package that has a script, use `bunx draft`, or invoke `node_modules/.bin/draft` after `bun install`.
- **Native library load errors** — confirm `packages/platform-native/native/<platform>-<arch>/` exists; rerun the fetch or build from source.
- **The app uses npm packages instead of local changes** — re-run `bun link @downdraft/<pkg>` in the app after installing dependencies.
- **No display or unstable GPU** — use the test harness with software rendering (`--renderer=cpu` or `DOWNDRAFT_GPU=swiftshader`) rather than interactive `draft dev`.

For deeper contributor-facing architecture notes and agent rules, see [`AGENTS.md`](./AGENTS.md).
