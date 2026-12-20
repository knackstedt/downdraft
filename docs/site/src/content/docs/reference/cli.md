---
title: CLI Commands
description: draft CLI tool reference
---

The DownDraft CLI is available as `draft` (installed via `@downdraft/cli`,
e.g. `node_modules/.bin/draft` in an app repo) or via `bun run
packages/cli/src/index.ts <command>` inside the engine monorepo.

Command synopses and flags mirror `packages/cli/src/usage.ts` — `draft help
<command>` prints the same information from the binary itself.

## Global options

| Flag | Description |
|---|---|
| `--help`, `-h` | Show help (`draft <cmd> --help` or `draft help <cmd>`) |
| `--version`, `-V` | Print the CLI version and exit |

App arguments, GPU/graphics env vars, and other configuration are covered
in [Configuration](/reference/configuration/); the automation harness is in
[Testing & Automation](/reference/testing/).

## `draft new [path] [options]`

Scaffold a new app project. `path` is the target directory (default:
current dir).

| Flag | Description |
|---|---|
| `--template <name>` | Project template: `minimal` / `physics` / `full` / `appmodule` / `app` (default: `minimal`) |
| `--name <n>` | Project name (defaults to directory basename) |
| `--description <d>` | Project description |
| `--author <a>` | Author name (written as `{ name }` in package.json) |
| `--version <v>` | Initial version (default: `0.1.0`) |
| `--ai-companion` | Scaffold `.devin/` config + `engine-prompt.md` |
| `--force` | Scaffold into a non-empty directory |
| `--list-templates` | List available templates and exit |

```bash
draft new my-app
draft new my-app --template=physics --ai-companion
draft new --list-templates
```

Template starting points:

| Template | Starting point |
|---|---|
| `minimal` | Smallest bootable declarative `AppModule` skeleton |
| `physics` | Visible falling/bouncing shape demo with a readable ECS integration example |
| `full` | Visible rotating cube/sphere ECS scene with an instanced WebGPU pass |
| `appmodule` | Renderer + sim worker with engine libraries, event routing, and save config |
| `app` | Desktop-style fullscreen html-ui application without a sim worker |

## `draft dev [options] [-- app-args...]`

Start the app on the native runtime (winit + wgpu) under a Bun, Node, or
Deno host. Run from an app directory — the app is inferred by walking up
from cwd for `downdraft.config.json` or `src/native-entry.ts`. Positional
args (including anything after `--`) are forwarded to the app, visible to
it as `process.argv.slice(2)`.

| Flag | Description |
|---|---|
| `--entry <path>` | App entrypoint file (defaults to `src/native-entry.ts`) |
| `--port <n>` | MCP HTTP port (default: auto-assign) |
| `--runtime <r>` | `bun` / `node` / `deno` — JS runtime hosting the dev shell (default: `DD_RUNTIME` env → `"runtime"` in `downdraft.config.json` → bun → node → deno auto-detect) |
| `--watch` | Back-compat no-op — the HMR dev shell always watches |
| `--no-hmr` | Disable HMR — spawn the entry directly (`bun run`), no dev shell |
| `--engine-source` | Resolve `@downdraft/engine`/`platform-native` from linked TypeScript source (default in the monorepo; enables file-level engine HMR) |
| `--engine-dist` | Resolve engine packages from their pre-built `dist/` tree (default outside the monorepo; externalized = near-zero transform cost, no engine-file HMR) |
| `--native` | Back-compat alias — native is the default runtime |
| `--native-debug` | Load debug native libraries (built via `build-native.mjs --debug`) — sets `DD_NATIVE_PROFILE=debug` for the spawned runtime |
| `--webui <b>` | Heavyweight web UI backend: `cef` (Chromium — desktop default) / `wpe` (embedded WebKit — linux dev/android) / `none` / `auto` (default: `DD_WEBUI_BACKEND` → `webui.backend` in `downdraft.config.json` → `auto`) |
| `--devtools-agent` | Inject the devtools agent into the dev shell — CDP inspector + network/console/heap feed for a devtools viewer (`DD_DEVTOOLS_AGENT=<path>` overrides the bundled agent) |
| `--verbose`, `-v` | Verbose logging |

> Each app boots from its own `src/native-entry.ts`. There is no root
> dispatcher or `DOWNDRAFT_APP` env var.

## `draft devtools [options]`

Launch the standalone devtools viewer (`@downdraft/devtools`) — attaches to
running/flaky targets over CDP/feed. Works from any directory.

| Flag | Description |
|---|---|
| `--runtime <r>` | `bun` / `node` / `deno` — JS runtime hosting the viewer (default: `DD_RUNTIME` env → auto-detect) |
| `--no-hmr` | Disable HMR — spawn the viewer entry directly (`bun run`), no dev shell |
| `--engine-source` | Resolve engine packages from linked TypeScript source (default in the monorepo) |
| `--engine-dist` | Resolve engine packages from their pre-built `dist/` tree (default outside the monorepo) |
| `--native-debug` | Load debug native libraries — sets `DD_NATIVE_PROFILE=debug` for the spawned runtime |
| `--verbose`, `-v` | Verbose logging |

## `draft debug [path] [options]`

Currently a diagnostic shell, not an app launcher: it prints the resolved
debug configuration and idles until Ctrl+C. `path` is recorded as the project
path (default: current dir), but no app process is started. Use `draft dev`
for interactive debugging or `draft release --mode=debug` for a debug build.

| Flag | Description |
|---|---|
| `--no-devtools` | Disable the devtools overlay (sets `DOWNDRAFT_DISABLE_DEVTOOLS=1`) |
| `--inspector` | Enable the Node inspector (`chrome://inspect`) |
| `--verbose`, `-v` | Verbose logging |

## `draft release [options]`

Native build + package pipeline — compiles the app to a standalone binary
via `scripts/package-native.mjs` (desktop) / `package-mobile.mjs`
(android). The legacy `build`, `dist`, `export`, `mobile`, and `build-apps`
commands were removed.

| Flag | Description |
|---|---|
| `--app <name>`, `-g` | App to release (`dev/apps/<app>` in the engine repo). For multiple apps use `--apps`. If omitted, infers from the current directory, or defaults to the only app in `dev/apps/` |
| `--apps <csv>` | Comma-separated app names (e.g. `app-a,app-b`) |
| `--target <t>`, `-t` | `win` / `linux` / `mac` / `android` / `all` (default: `all`; android can't mix with desktop targets) |
| `--format <csv>` | Package formats: `dir` / `deb` / `appimage` / `flatpak` / `rpm` (linux only; default: `build.linux.target` in package.json, else `dir`) |
| `--runtime <r>` | `bun` / `node` / `deno` / `all` — JS runtime embedded in the package (default: `build.runtime` in package.json → `"runtime"` in `downdraft.config.json` → `bun`). `node`/`deno` are linux-only today |
| `--stage <s>` | `build` / `package` / `release` (default: `release`; all compile the native binary) |
| `--mode <m>` | Build mode: `dev` / `debug` / `prod` (default: `prod`) |
| `--abi <csv>` | Android ABI(s): `arm64-v8a` / `x86_64` / `all` (android target only; default: `arm64-v8a`) |
| `--min-sdk <n>` | Android minimum SDK (default 30; android target only) |
| `--node-flavor <f>` | Embedded Node build flavor: `full` (default) or `lite` — lite drops intl/inspector/sqlite/amaro (android target only) |
| `--libs <csv>` | Force-include optional engine cdylibs (android target only) |
| `--exclude-libs <csv>` | Exclude optional engine cdylibs (android target only) |
| `--no-strip` | Keep debug info/symtab in packaged `.so`s for native debugging (android target only) |
| `--out <dir>` | Artifact output directory (default: `release`) |
| `--skip-build` | Alias for `--stage=package` |
| `--build-only` | Alias for `--stage=build` |
| `--mcp` | Retain the MCP automation endpoint in the packaged binary (stripped by default) |
| `--bytecode` | Embed pre-compiled bytecode in the bun-compiled binary — now the default; the flag is a no-op kept for compatibility (bun runtime only) |
| `--no-bytecode` | Opt out of bytecode embedding — smaller binary, slower cold start (bun runtime only) |
| `--webui <b>` | Heavyweight web UI backend to stage: `cef` / `wpe` / `none` / `auto` (default: `webui.backend` in `downdraft.config.json`, else `auto`) |
| `--verbose`, `-v` | Verbose logging |

```bash
draft release --app=my-app                          # full release, all desktop targets
draft release --app=my-app --stage=build            # compile only
draft release --app=my-app --target=linux --format=deb,rpm
draft release --app=my-app --target=linux --runtime=all --format=deb,appimage,flatpak
draft release --app=my-app --target=android         # android APK
draft release --apps=app-a,app-b --target=all       # multiple apps
```

### What gets produced

- **win / mac** — a standalone Bun binary (`<out>/<app>-<target>`) via
  `packages/cli/scripts/package-native.mjs`, plus a sibling `native/`
  cdylib and `dd-assets/` staging tree. Windows binaries get
  version-info/icon resource stamping via `resedit`.
- **linux** — `packages/cli/scripts/package-desktop.mjs`, a
  native desktop packager. The appdir layout is identical across
  runtimes (`<exe>` + `bundle/` + `native/` + `dd-assets/`, all anchored on
  `dirname(process.execPath)`); each `--format` then wraps it:
  - `dir` — the staged appdir verbatim
  - `deb` — `dpkg-deb` package (`/usr/lib/<exe>` + `/usr/bin` symlink + desktop file + hicolor icons)
  - `appimage` — AppDir + `appimagetool` (auto-downloaded to `~/.cache/downdraft/tools/`; works without FUSE via `APPIMAGE_EXTRACT_AND_RUN`)
  - `flatpak` — generated manifest + `flatpak-builder` + `build-bundle`
  - `rpm` — same payload layout as deb, assembled with `rpmbuild`
- **android** — `packages/cli/scripts/package-mobile.mjs` assembles the APK
  directly (no Gradle): bundle + workers emitted as `.mjs`, embedded
  libnode, `lib/<abi>/` engine + app `.so`s, `.node` addons staged under
  the bundle's `native/` dir.

Bytecode embedding is the default for bun-compiled binaries (~15–20%
faster cold boot at ~+9% size); `--no-bytecode` opts out. See the
[Packaging & Distribution guide](/guides/packaging/) for the `build` block
in `package.json` and the runtime matrix.

### Removed commands

| Old command | Equivalent |
|---|---|
| `draft build` | `draft release --stage=build` |
| `draft dist` | `draft release --stage=package` |
| `draft export` | `draft release --stage=package` |
| `draft build-apps` | `draft release --apps=<csv>` |
| `draft mobile` | `draft release --target=android` |

## `draft assets <command> [project] [options]`

Manage remote asset packs. `command` is one of `init` / `add-store` /
`add` / `pull` / `push` / `list`; `project` defaults to the current dir.

| Subcommand | Description |
|---|---|
| `init` | Create an empty `downdraft.assets.json` manifest |
| `add-store <name>` | Add a blob store backend to the manifest |
| `add <pack>` | Add an asset pack to the manifest |
| `pull` | Download all manifest packs to local cache |
| `push` | Upload local `assets/` dir to configured store |
| `list` | Show manifest packs and local cache status |

**`add-store` flags:**

| Flag | Description |
|---|---|
| `--bucket=<name>` | S3 bucket name (required) |
| `--endpoint=<url>` | S3-compatible endpoint URL |
| `--region=<r>` | AWS region (default: `us-east-1`) |
| `--path-style` | Use path-style addressing |

**`add` flags:**

| Flag | Description |
|---|---|
| `--version=<v>` | Pack version (default: `1.0.0`) |
| `--store=<name>` | Store name — must exist in manifest (required) |
| `--path=<p>` | Remote path prefix (defaults to pack name) |

**`push` flags:**

| Flag | Description |
|---|---|
| `--pack=<name>` | Pack name to push (defaults to first pack) |
| `--store=<name>` | Store name to push to |
| `--path=<p>` | Remote path prefix override |

**Global flags:** `--verbose`, `-v` — verbose logging.

## `draft mcp <action> [args] [options]`

Call MCP automation tools on a running app. Output contract: payload on
stdout, diagnostics on stderr; exit 0 = ok, 1 = tool/transport/usage error.

| Action | Args | Description |
|---|---|---|
| `instances` | — | List live app instances (pid, port, appId) |
| `tools` | — | `tools/list` (name + description); `--schema <name>` prints one tool's inputSchema JSON |
| `call` | `<tool> [json]` | `tools/call` with optional JSON arguments |
| `screenshot` | `<file.png>` | `capture_screenshot` → file |
| `stdio` | — | stdio→HTTP JSON-RPC bridge (for local MCP clients) |
| `run` | `<script> [script-args]` | Launch app → run script (gets `DOWNDRAFT_MCP_URL`) → kill |

| Flag | Description |
|---|---|
| `--app-id <id>` | Select instance by appId |
| `--pid <n>` | Select instance by PID |
| `--url <url>` | Explicit MCP HTTP URL (skips PID-file discovery) |
| `--token <t>` | Bearer token (auto-read from `<pid>.token` otherwise) |
| `--editor` | Target the instance's editor endpoint (`<pid>.editor` — `createMcpModule` `transport:"http"`) instead of the automation endpoint |
| `--json` | Print the raw result envelope (image data elided to `{bytes}` unless `--out`) |
| `--out <file>` | Write image/binary result blocks to file(s) |
| `--max-bytes <n>` | Cap printed output in bytes (default 262144) |
| `--schema <name>` | `tools` action: print one tool's inputSchema JSON |
| `--app <name>`, `-g` | `run` action: app name (`dev/apps/<name>`) |
| `--entry <path>` | `run` action: explicit native entry file |
| `--headed` | `run` action: show the app window |
| `--gpu <b>` | `run` action: WebGPU backend — `auto` / `hardware` / `swiftshader` (default: `auto`) |
| `--deterministic` | `run` action: `DOWNDRAFT_DETERMINISTIC=1` (fixed seed, paused render loop) |
| `--port <n>`, `-p` | `run` action: pin the MCP port (default: auto) |
| `--timeout <ms>` | Per-request timeout ms; readiness budget for `run` |
| `--verbose`, `-v` | Verbose logging |

```bash
draft mcp instances
draft mcp tools --schema get_world_state
draft mcp call set_test_state '{"weather":1}'
draft mcp screenshot shot.png
draft mcp run script.ts --app my-app
```

## `draft test [options]`

Run e2e tests via `bun:test` — SwiftShader + deterministic by default. Sets
the harness env vars and spawns `bun test <spec>`; it does **not** launch
the app itself — that is the spec's job (the default smoke specs use the
in-app MCP RPC harness). Details: [Testing &
Automation](/reference/testing/).

| Flag | Description |
|---|---|
| `--app <name>`, `-g` | App to test (`dev/apps/<app>`; **required**) |
| `--spec <path>`, `-s` | Spec file to run (default: `tests/e2e/<app>-smoke.spec.ts`, falling back to `tests/e2e/external/` or the app's own `tests/e2e/`) |
| `--port <n>`, `-p` | MCP port (`0` = auto-assign a free port; default: `0`) |
| `--renderer <r>`, `-r` | WebGPU backend: `cpu` = SwiftShader, `gpu` = hardware (default: `cpu`) |
| `--no-deterministic` | Disable fixed seed / render loop pause |
| `--headed` | Show the window instead of running headless |
| `--verbose`, `-v` | Verbose logging |

## `draft plugin` / `draft mod`

Manage user-authored plugins/mods — runtime extensions under
`<app>/plugins/`. `draft mod` is an alias for `draft plugin` that scaffolds
`mod.json` manifests (and defaults to the `asset` format) instead of
`plugin.json`.

```
draft plugin new <name> --format <format> --app <app> [options]
draft plugin list [app-filter]
```

**Subcommands:** `new` (scaffold a plugin/mod directory), `list` (list
discovered `plugin.json`/`mod.json` in `dev/apps/*/plugins/*` and
`games/*/plugins/*`).

**Options for `new`:**

| Flag | Description |
|---|---|
| `--format <f>` | `worker-js` / `quickjs` / `wasm` / `asset` (default: `worker-js` for `plugin`, `asset` for `mod`) |
| `--app <app>` | Target app appId (**required**, e.g. `my-app`) |
| `--name <n>` | Display name (default: derived from id) |
| `--version <v>` | Plugin version (default: `1.0.0`) |
| `--author <a>` | Author name |
| `--description <d>` | Short description |
| `--target <dir>` | Target directory (default: current dir) |
| `--force` | Overwrite if directory exists |
| `--with <ext>` | (`mod` only, repeatable) Include extension bucket: `assets` / `maps` / `physics` / `shader-postfx` / `shader-material` |

```bash
draft plugin list
draft plugin new my-plugin --app=my-app                # plugin.json (worker-js)
draft plugin new my-plugin --app=my-app --format=wasm
draft mod new my-mod --app=my-app --with assets        # mod.json (asset)
```

## Examples

```bash
# Scaffold + run
draft new my-app --template=physics --ai-companion
cd my-app && draft dev

# Build for production
draft release --app=my-app --target=win
draft release --app=my-app --target=all --out=release

# Run e2e tests
draft test --app=my-app
draft test --app=my-app --renderer=gpu --headed

# Manage assets
draft assets init
draft assets add-store s3 --bucket=my-bucket --region=us-east-1
draft assets add textures --store=s3 --version=1.0.0
draft assets push
draft assets list
```
