---
title: Configuration
description: downdraft.config.json fields, runNativeAppModule boot options, the package.json build block, and environment variables
---

DownDraft apps are configured in three distinct places, which must not be
confused:

| Layer | File / API | Consumed by |
|---|---|---|
| App config | `downdraft.config.json` | `draft dev` / dev shell / GPU policy / webui resolution at runtime |
| Boot options | `runNativeAppModule(module, opts)` in `src/native-entry.ts` | the native host at process boot |
| Packaging config | the `build` block in `package.json` | `draft release` packagers only — never read at runtime |

## `downdraft.config.json`

The file lives at the app root. `draft dev` and the GPU adapter policy find
it by walking up from the cwd (or via `DD_APP_DIR`); its presence also marks
a directory as an app. Unknown fields are ignored.

### Top-level fields

| Field | Type | Description |
|---|---|---|
| `name` | string | App name — written by `draft new`; used as a fallback window title |
| `version` | string | App version — written by `draft new` |
| `runtime` | `"bun" \| "node" \| "deno"` | JS runtime hosting the dev shell / embedded in packages. Overridden by `--runtime` and `DD_RUNTIME` |
| `gpu` | object | GPU adapter policy — see below |
| `native` | object | Early-boot window/host hints for the dev shell — see below |
| `webui` | object | Heavyweight web UI settings — `{ "backend": "cef" \| "wpe" \| "none" \| "auto" }` |
| `hmr` | object | Dev-shell HMR tuning — see below |

### `gpu` block

Resolved by `packages/platform-native/src/gpu/adapter-policy.ts`.
Precedence (highest first): spawn-time env vars → this block → persisted
crash-latch state in `<userData>/gpu/gpu-state.json`.

| Field | Values | Description |
|---|---|---|
| `mode` | `"performance" \| "stability"` | Coarse preset. `performance` = hardware-only, fail rather than degrade (games). `stability` = graceful chain vulkan → gl/virgl → software (desktop apps). Granular fields set beside it override individual pieces of the preset |
| `adapter` | `"auto" \| "hardware" \| "software"` | `auto` (default) tries hardware first with software failover; `hardware` insists on the real adapter; `software` goes straight to the fallback adapter (llvmpipe/lavapipe — the "swiftshader" path) |
| `backend` | `"auto" \| "vulkan" \| "gl" \| "metal" \| "dx12"` | Restrict the wgpu instance to one backend. `gl` (virgl/GLES) is experimental — presents on Wayland with caveats (no view-format reinterpretation, no `captureScreenshot`, narrower features) |
| `softwareFallback` | boolean | `auto` mode: retry on the software adapter when the hardware attempt fails, is denied, or crashed last boot (default `true`) |
| `glFallback` | boolean | `auto`+`backend:auto`: retry on the GLES backend before dropping to software (set by `mode:"stability"`) |
| `memoryHints` | `"memoryusage" \| "performance"` | wgpu device allocator mode. `memoryusage` (default) keeps GPU heap reservations small; `performance` restores the old large-block allocator for allocation-heavy apps. Aliases such as `memory-usage`/`MemoryUsage` are accepted |
| `deny` | string[] | Extra adapter denylist substrings, matched case-insensitively against `driver\|name\|backend`. The built-in denylist is `venus`, `gfxstream` — drivers that `abort()` inside `requestDevice` |

Apps without a config file (test-beds, bespoke `createNativeHost` callers)
get the defaults wholesale: `auto` adapter with `softwareFallback` on and
`memoryHints:"memoryusage"`.

Repeated hardware-boot crashes latch the app onto the software adapter via
`<userData>/gpu/gpu-state.json`; the latch self-heals when the driver stack
identity changes or the probation window elapses. Deleting the file or
setting `adapter:"hardware"` retries hardware immediately.

### `native` block

Read by the dev shell (`draft dev`) for the early boot: the window and GPU
device are created while the entry module graph is still transforming, then
adopted by the entry's own `createNativeHost()` call. Apps without a
`native` block simply boot later. Several fields duplicate
`runNativeAppModule` options — the block exists so the dev shell knows them
*before* evaluating app code.

| Field | Type | Description |
|---|---|---|
| `appId` | string | Per-app identifier (`downdraft-<app>`) — scopes the userData dir (saves, import cache, GPU crash latch) and the single-instance lock |
| `desktopAppId` | string | Linux desktop-entry identity (Wayland app_id / X11 WM_CLASS) when it intentionally differs from `appId` |
| `hidden` | boolean | Mirror of the entry option for the dev shell's early window boot — important for document-style hidden primary anchors |
| `skipTaskbar` | boolean | Mirror of the entry option for the dev shell's early window boot |
| `title` | string | Window title (fallback: `name`, then `"Downdraft"`) |
| `width` / `height` | number | Window size (default 1280×720) |
| `focused` | boolean | Request window activation on launch |
| `splash` | boolean | `false` disables the splash screen attached before first frame |
| `singleInstance` | boolean | Opt into one OS process per appId — later launches forward `{argv,cwd}` to the primary and exit |
| `external` | string[] | Extra native deps (NAPI addons, FFI modules) the dev shell must never runner-evaluate — resolved natively instead. `koffi` is always external |

### `webui` block

| Field | Values | Description |
|---|---|---|
| `backend` | `"cef" \| "wpe" \| "none" \| "auto"` | Heavyweight web UI backend. `cef` (Chromium) is the desktop default; `wpe` (embedded WebKit) targets linux dev/android; `none` disables the tier. Effective precedence: `createWebUi({ backend })` in code → `--webui` → `DD_WEBUI_BACKEND` → this config field |

### `hmr` block

Dev-shell tuning (`draft dev` only). Path lists are substring-matched
against normalized POSIX-style paths and extend the built-in defaults.

| Field | Type | Description |
|---|---|---|
| `simPaths` | string[] | Additional paths whose files classify as sim/worker updates (Tier-2 hot swap). Defaults cover `/src/simulation/`, `/src/sim/`, `/src/shared/`, `/shared/`, `/libraries/`, `/modules/` |
| `excludePaths` | string[] | Paths excluded from update classification |
| `hostRestartPaths` | string[] | Paths whose change forces a Tier-4 host restart (default: the platform-native sources) |
| `processRestartPaths` | string[] | Paths whose change forces a Tier-5 process respawn (default: dev shell itself, `downdraft.config.json`, `bunfig.toml`, `deno.json`, `vite.config.ts`, `vite-options.ts`) |
| `watchIgnored` | string[] | Extra watcher ignore patterns |
| `ackTimeoutMs` | number | Worker-swap acknowledgement timeout in ms (default `30000`) — also bounds the supervisor's session/host restart fallbacks |

## `runNativeAppModule` boot options

`src/native-entry.ts` boots the app with
`runNativeAppModule(appModule, opts)` from `@downdraft/platform-native`.
These options are code, not config — they are the authoritative boot values
(the `native` config block only mirrors some of them for the dev shell's
early boot).

| Option | Type | Description |
|---|---|---|
| `title` | string | Window title (required) |
| `appId` | string | Per-app identifier — **required**: scopes the userData dir (saves, import cache, localStorage) and enables the bridge |
| `desktopAppId` | string | Desktop-entry identity (Wayland app_id / X11 WM_CLASS); defaults to `appId`. Set to the packaged desktop-file id (e.g. `com.example.app`) when the storage id differs |
| `width` / `height` | number | Window size (default 1280×720) |
| `hidden` | boolean | Create the primary window invisible. Document-style apps pair this with `skipTaskbar` so the process-special primary is only a lifecycle anchor |
| `skipTaskbar` | boolean | Omit the primary window from taskbar/dock window lists where the WM supports utility windows |
| `focused` | boolean | Request activation on launch. Default: `true` for packaged apps, `false` under `draft dev` (dev restarts must not steal focus) |
| `closePolicy` | `"lastWindow" \| "explicit"` | `"lastWindow"` (default): an accepted close request quits the process. `"explicit"`: close only hides the window — the process stays alive until `downdraft.quit()` (tray/background apps) |
| `onCloseRequest` | `(win) => boolean \| Promise<boolean>` | Close veto — resolve `false` to keep the window mapped. Arms the native close intercept |
| `singleInstance` | boolean | Opt into one OS process per appId (default `false`); later launches forward `{argv,cwd}` to the primary. For dev-shell early-boot accuracy also set `native.singleInstance` in the config |
| `focusOnSecondInstance` | boolean | Raise + focus the primary window on a forwarded launch (default `true` with `singleInstance`); set `false` when handling `downdraft.onSecondInstance` differently |
| `engineVersion` | string | Engine/app version stamped into saves + the feature log |
| `iconPath` | string | Image decoded as the window icon (`_NET_WM_ICON`, taskbar icon, xdg-toplevel-icon where supported) |
| `mcp` | `boolean \| NativeMcpOptions` | MCP server options (`{ port, requireAuth }`), or `false` to disable (default: ephemeral port) |
| `host` | object | Extra `createNativeHost` overrides (`screenshotPath`, `screenshotAfterFrames`, …) |

## The `build` block in `package.json` (packaging only)

`draft release` reads a `build` block from the app's `package.json`. It is **never read at runtime** — do not confuse it
with `downdraft.config.json`.

```jsonc
{
  "build": {
    "appId": "com.example.app",        // desktop-file / bundle identity
    "productName": "My App",
    "icon": "assets/icon.png",
    "runtime": "bun",                  // bun | node | deno — embedded JS runtime
    "executableName": "my-app",
    "files": ["extra/path"],           // additional paths copied into the appdir
    "protocols": [{ "schemes": ["myapp"] }],       // URL-scheme handlers
    "fileAssociations": [{                       // document types owned by the app
      "ext": "ddscene",
      "name": "Scene",
      "mimeType": "application/x-ddscene"
    }],
    "linux": {
      "target": ["deb", "appimage", "flatpak"],  // default --format set
      "category": "Development",
      "maintainer": "You <you@example.com>",
      "synopsis": "…",
      "description": "…",
      "icon": "assets/icon.png"
    },
    "deb":     { "section": "utils", "priority": "optional", "depends": [] },
    "flatpak": { "runtime": "org.freedesktop.Platform", "runtimeVersion": "…", "sdk": "org.freedesktop.Sdk", "finishArgs": [] },
    "rpm":     { "license": "…", "release": "…", "depends": [] }
  }
}
```

CLI flags override these values (`--runtime`, `--format`, …). `protocols`
and `fileAssociations` follow electron-builder's shape. Linux installable
formats receive the desktop-entry `MimeType=` list plus shared-mime-info XML
for private `application/x-*` types; Windows single-binary packaging emits a
per-user `<exe>.integrations.reg` installer/first-run artifact. macOS bundle
integration is deferred until macOS packaging produces a real `.app`. See the
[Packaging & Distribution guide](/guides/packaging/) for the full matrix.

## Environment variables

### Runtime selection & dev shell

| Variable | Values | Purpose |
|---|---|---|
| `DD_RUNTIME` | `bun` \| `node` \| `deno` | JS runtime for the dev shell (overridden by `--runtime`; overrides config `"runtime"`) |
| `DD_APP_DIR` | path | Overrides config-file discovery for the GPU policy |
| `DD_APP_ARGS` | JSON array | App arguments carried into the dev shell, rewritten onto `process.argv` before the entry evaluates |
| `DD_NATIVE_PROFILE` | `debug` | Resolve `<plat>-<arch>-debug/` native lib dirs (set by `--native-debug`) |
| `DD_ENGINE_SOURCE` / `DD_ENGINE_DIST` | `1` | Resolve `@downdraft/engine` / `@downdraft/platform-native` from linked TS source vs pre-built `dist/` (set by `--engine-source` / `--engine-dist`; default: source inside the monorepo, dist outside) |
| `DD_DEVTOOLS_AGENT` | `1` \| path | Inject the devtools agent into the dev shell (`--devtools-agent`); a path overrides the bundled agent module |
| `DD_LOG_THEME` | `dark` \| `light` | Log color theme — the CLI detects it once against the real TTY and forwards it to spawned children |
| `DD_RESTART_EXIT` | exit code `75` | Internal: the dev shell's Tier-5 respawn signal to the CLI |

### GPU / native rendering

| Variable | Values | Purpose |
|---|---|---|
| `DOWNDRAFT_GPU` | `swiftshader` \| `hardware` \| `auto` | Adapter selection: `swiftshader` forces the software adapter, `hardware` insists on the real one, `auto` tries hardware first with failover |
| `DOWNDRAFT_GPU_MODE` | `performance` \| `stability` | Same preset as config `gpu.mode` |
| `DOWNDRAFT_GPU_BACKEND` | `auto` \| `vulkan` \| `gl` \| `metal` \| `dx12` | Restrict the wgpu instance to one backend (`gl`/virgl is experimental — no screenshots, gamma caveats) |
| `DOWNDRAFT_GPU_FALLBACK` | `0` \| `1` | Toggle the automatic software-adapter failover (default `1`) |
| `DOWNDRAFT_GPU_DENY` | csv substrings | Extend the built-in adapter denylist (`venus`, `gfxstream`) |
| `DOWNDRAFT_GPU_TIMESTAMPS` | `1` | Enable extended wgpu timestamp features on non-CPU adapters — off by default (device loss on lavapipe-class rasterizers and some discrete Vulkan drivers) |
| `DOWNDRAFT_VULKAN_ICD` | `all` \| csv names \| `a:b` paths | Restrict the Vulkan loader's ICD set (Linux) — memory-footprint knob for multi-GPU hosts |
| `DOWNDRAFT_GPU_MEMORY_HINTS` | `performance` \| `perf` \| `memory` \| `memoryusage` \| `memory-usage` | Spawn-time override for config `gpu.memoryHints` (case-insensitive). `memoryusage` is the default — smaller GPU heap reservations with little/no frame-time cost for typical apps. `performance`/`perf` restores the old large-block allocator |

### Window / process behavior

| Variable | Values | Purpose |
|---|---|---|
| `DOWNDRAFT_HEADLESS` | `1` | Create the window unmapped for headless automation (rendering and screenshots still work) |
| `DOWNDRAFT_HEADED` | `1` | Show the window on a test/automation run — wins when both are present |
| `DOWNDRAFT_DETERMINISTIC` | `1` | Skip autosave, no devtools auto-open/error dialogs, paused render loop (on-demand frames via MCP) |
| `DOWNDRAFT_AUTOMATION` | `1` / `0` | Marks the process as harness-launched — composites the magenta "AUTOMATION" frame marker. `0` opts out even when headless/headed signals are present (pixel-clean captures) |
| `DOWNDRAFT_MULTI_INSTANCE` | `1` | Opt out of the per-app `singleton.lock` |
| `DOWNDRAFT_DISABLE_DEVTOOLS` | `1` | Disable the devtools UI entirely (set by `draft debug --no-devtools`) |
| `DOWNDRAFT_CLI_STRICT` | `1` | Hard-error on unknown CLI flags (warns by default) |
| `DOWNDRAFT_STRICT_DIAGNOSTICS` | `0` \| `1` | Runtime: force-disable/enable module DI validation (default follows dev mode) |
| `DOWNDRAFT_MCP` | `1` | Route logs to stderr, keeping stdout clean for MCP JSON-RPC |
| `DOWNDRAFT_NO_ACCESSIBILITY` | `1` | Do not enable desktop accessibility adapters (Linux AT-SPI, Windows UIA, macOS NSAccessibility) |
| `DD_ACCESSIBILITY_LIB` | path | Development override pointing at a specific Linux `libdowndraft_accessibility` build |

### MCP transport & client discovery

| Variable | Values | Purpose |
|---|---|---|
| `MCP_PORT` | port | Pin the automation endpoint's port (default ephemeral) |
| `MCP_TIMEOUT_MS` | ms | MCP round-trip timeout — must exceed the longest `wait_for_condition` call |
| `MCP_AUTH` | `0` | Opt out of bearer-token auth on the HTTP transport (default: required; token in the mode-0600 `<pid>.token` file) |
| `MCP_APP_ID` / `MCP_PID` | appId / pid | Narrow client discovery to a specific instance |
| `DOWNDRAFT_MCP_TOKEN` / `MCP_TOKEN` | token | Bearer token override for MCP clients |
| `DOWNDRAFT_MCP_URL` / `MCP_HTTP_URL` | url | Explicit endpoint URL — skips PID-file discovery |
| `DOWNDRAFT_MCP_ENDPOINT` | `editor` | Connect to the instance's editor endpoint instead of the automation endpoint |
| `MCP_EDITOR_PORT` | port | Pin the editor endpoint's port (`createMcpModule` http transport; default ephemeral) |

### WebUI & misc

| Variable | Values | Purpose |
|---|---|---|
| `DD_WEBUI_BACKEND` | `cef` \| `wpe` \| `none` \| `auto` | Web UI backend (overridden by `--webui` and `createWebUi` opts; overrides config `webui.backend`) |
| `DD_WEBUI_NO_NSWRAP` | `1` | Opt out of the user+mount namespace wrap the vendored WPE runtime needs on Linux |
| `DD_WEBUI_WPE_PREFIX` | path | Override the vendored WPE distribution directory |
| `AUDIO_NATIVE_PATH` | path | Point the Kira audio backend at a specific `libdowndraft_audio` build |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | — | S3 credentials fallback for `draft assets` (manifest config wins) |
| `DISPLAY` | — | When absent, `draft test` wraps the spec in `xvfb-run` (winit needs an X server even when the window is unmapped) |

Test-harness usage of these variables is covered in
[Testing & Automation](/reference/testing/).
