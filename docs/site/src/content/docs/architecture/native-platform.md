---
title: Native Platform
description: platform-native package — cdylib layout, host boot, ABI, artifacts, tri-runtime notes
---

`@downdraft/platform-native` is the native host layer: a Rust/winit/wgpu platform accessed through runtime-adapted FFI. It replaces the removed Electron/Capacitor shells. App code boots from `src/native-entry.ts`, normally through `runNativeAppModule()` in `packages/platform-native/src/native-app-module.ts`.

The JavaScript runtime is interchangeable:

| Runtime | FFI backend | Notes |
|---|---|---|
| Bun | `bun:ffi` | default dev/runtime host and packaging compiler |
| Node | `koffi` | loader shims supplied through `ffi/wgsl-loader.mjs` |
| Deno | `Deno.dlopen` | uses the root generated `deno.json` import map |

`packages/platform-native/src/ffi/ffi-adapter.ts` exposes one bun:ffi-shaped API over all three. Treat pointer values as opaque `number | bigint`: never coerce a pointer with `Number()` when it must round-trip into FFI, because addresses above 2^53 lose low bits (common on Android).

## Native libraries and ABI

The core artifact is `libdowndraft_platform` (`packages/platform-native/native-rs/`). Companion cdylibs provide optional subsystems such as controller input, secrets, physics, OSR/Blitz, audio, and WebUI. Rust exports use stable prefixes such as `dd_window_*`, `dd_hotkey_*`, `wgpu_shim_*`, `image_shim_*`, `ft_shim_*`, and `dd_webui_*`.

Every native library exports `dd_abi_version()`. TypeScript loaders probe that symbol before binding the full FFI spec and compare it against the `EXPECTED_*_ABI` constants in `packages/platform-native/src/ffi/abi.ts`. A mismatch, missing export, or unloadable artifact fails early with a stale-artifact diagnosis instead of a missing-symbol or signature-corruption failure later. Rust and TypeScript ABI constants must be bumped together; `packages/platform-native/test/native-abi-sync.spec.ts` keeps the pairs synchronized. Genuinely optional extension groups may remain capability probes, but promoting an optional symbol into the required surface is an ABI change.

## What the platform provides

- **GPU** — the `wgpu` crate behind flattened `wgpu_shim_*` exports. `src/gpu/wgpu-wrapper.ts` and related files implement the WebGPU-shaped `GPU`, `GPUAdapter`, `GPUDevice`, `GPUQueue`, texture/buffer/encoder objects, and validation guards. `installGPU()` installs `navigator.gpu`; engine renderer code uses the standard-looking API rather than platform-specific calls.
- **Windowing** — `winit` behind `dd_window_*`. `NativeWindow` runs the event loop, translates input into DOM-compatible events, implements `requestAnimationFrame`, handles close policy/interception, focus, visibility, fullscreen, theme, display metrics, clipboard, and window state. `NativeSurface` implements the engine `RenderSurface` contract plus a `GPUCanvasContext`-shaped `getContext("webgpu")`.
- **Linux window identity/icons** — the window identity is the reverse-DNS-style desktop id when supplied. On Linux the window layer also binds `xdg_toplevel_icon_v1` directly when the compositor advertises it, supplying decoded pixel icons that winit 0.30 cannot send on Wayland; compositors without the protocol use the `app_id` → desktop-entry lookup.
- **Images/canvas pieces** — the Rust `image` crate backs `createImageBitmap`; `installImagePolyfills()` installs `ImageBitmap`, `OffscreenCanvas`, `ImageData`, and related polyfills. cosmic-text backs the `ft_shim_*` text raster path.
- **WGSL validation** — `dd_wgsl_validate` runs naga in-process for build/dev-time validation.
- **Assets** — filesystem globbing backs `nativeGlob()`/`createGlob` where `import.meta.glob` is unavailable.
- **Desktop integration** — optional/lazy FFI groups cover dialogs and notifications, native app menus where available, tray icons, close interception, window controls, and second-instance forwarding. Feature absence degrades to `null`/`false` or an in-window fallback rather than a hard dependency.
- **MCP** — an in-process automation server when enabled; packaged builds strip it by default unless packaged with `--mcp`, and even then it is runtime-gated by `DOWNDRAFT_MCP=1`.

There is intentionally no `document` global. `RenderSurface` is the render-target abstraction.

## Host boot order

`createNativeHost()` (`packages/platform-native/src/native-host.ts`) is the canonical host constructor. Its important ordering is:

1. Reuse a live host under the dev shell, or adopt the early-host window/GPU parts if `early-host.ts` already created them.
2. Install GPU/image/asset polyfills and resolve per-app storage. If requested, acquire the single-instance lock before mapping a second window.
3. Create or adopt the `NativeWindow`, install lifecycle/error/window-state hooks, and start the event loop **before** waiting for the GPU. This keeps the window responsive while adapter acquisition and module initialization continue.
4. Start `acquireAdapterAndDevice()` and host-services initialization so they overlap. Adapter selection is policy-driven; see [GPU Adapter Policy](/architecture/gpu-adapter-policy/).
5. Install rAF and DOM polyfills before spawning workers.
6. Await the adapter/device. Repoint globals if a fallback tier won on a secondary wgpu instance, install shader validation, create exactly one `GpuShareBroker` for the device, and create the `GpuPassMailbox`.
7. Configure the surface with `RENDER_ATTACHMENT | COPY_DST | COPY_SRC`, install the pre-present readback hook, and attach the boot splash when appropriate.
8. Initialize optional controller/secrets backends, create the typed `downdraft` bridge over host services, and start MCP when enabled.
9. Register the host on `globalThis.__nativeHost` and attach it to the dev-shell session tracker when present.

The host owns **the** process device. `AppRenderer` borrows it; it does not request a second device or reconfigure the same surface.

Restart recovery is host-owned. `__ddRequestRestart` is a session restart under the dev shell; outside it, `native-restart.ts` performs a detached self-respawn. `window.location.reload()` is not a native recovery mechanism.

Teardown is ordered: retire shared GPU workers, stop workers/session work, dispose bridge/services/MCP, destroy the window/surface, destroy the device, and only then release the wgpu instance. If attached workers still exist, native handles may deliberately be leaked rather than freed under an in-flight FFI call.

## Surface and frame semantics

After each rAF dispatch the window auto-presents via `queueMicrotask` (DOM end-of-frame semantics), so bespoke render loops that never call `context.present()` still present. `present()` itself skips frames that acquired nothing or acquired-but-never-wrote. The written flag is flipped at `queue.submit()`, not at encode time, through `WgpuCommandBuffer.writeTargets`; a dropped, invalid, or abandoned buffer cannot mark a texture written.

**Frame-retention trap:** dirty-skip renderers rely on skipped frames never acquiring the swapchain. Any engine/module code that calls `context.getCurrentTexture()` unconditionally per frame — an auto-clear, a UI composite/blit — fabricates a frame and presents it over black. Use `context.peekCurrentTexture()` to join a frame that already exists. `viewportCount=0` + dirty-skip apps must pass `clearColor: null` so `AppRenderer`'s auto-clear does not acquire either.

## Desktop identity and storage identity

`appId` scopes storage (saves, cache, settings, window state, instance lock). `desktopAppId` is the window/desktop-entry identity and defaults to `appId`; use it when the packaged desktop-file id intentionally differs from the stable storage id. The distinction is documented in detail in [Engine Internals](/architecture/engine-internals/#per-app-storage-isolation). The dev shell's early boot reads `native.desktopAppId`/`native.appId` from `downdraft.config.json`, so keep config and entry values synchronized.

## Artifact distribution and resolution

Native binaries are not committed to the repository and consumers do not compile them by default:

- npm optional dependencies named `@downdraft/native-<platform>-<arch>` carry prebuilt release artifacts;
- `bun run fetch:native` in `packages/platform-native` downloads the matching GitHub-release bundle into staging directories;
- `bun run build:native` builds the Cargo workspace for local development;
- CI builds the platform matrix and publish workflows repack artifacts into npm packages.

`ffi/lib-paths.ts` resolves libraries through env overrides, crate `dist/`/`native/` staging, workspace `target/`, npm platform packages, packaged `<exe>/native/`, and system paths. `DD_NATIVE_PROFILE=debug` prepends debug-artifact locations; release resolution never searches debug directories. Prefer `build-native.mjs` over manual copies: it uses explicit target triples, while a bare Cargo build writes to a different `target/release/` shape and is an easy way to stage stale artifacts.

## Source layout

Important TypeScript directories under `packages/platform-native/src/`:

| Path | Role |
|---|---|
| `ffi/` | runtime-neutral FFI, ABI handshake, library resolution, worker/loader shims |
| `gpu/` | WebGPU wrapper, adapter policy/boot, shared-device protocol, pass mailbox |
| `window/` | `NativeWindow`, `NativeSurface`, splash, input/event translation |
| `dom/` | DOM-shaped event/worker/storage polyfills |
| `bridge/` | `downdraft` HostAPI implementation, dialogs/menus/tray/settings/paths |
| `services/` | `HostServices`, services worker, `HostSaveStore` |
| `dev/` | dev shell, early host, HMR runtime, session tracker, devtools agent |
| `mcp/` | native MCP HTTP server and artifact endpoints |
| `osr/` | host side of Blitz-backed native OSR panels |
| `webui/` | host facade for the heavyweight browser-backed UI tier |

## Cross-runtime rules

- Never assume `Bun.*`, `bun:ffi`, or `bun:test` in app/engine runtime code. Runtime-specific behavior belongs behind capability detection.
- Shared modules must not statically import CSS or rely on bundler-only transforms.
- JSON imports should use `with { type: "json" }` where a real module graph requires it.
- Node has no global `Worker`; the native polyfills wrap `worker_threads`, and `ffi/worker-bootstrap.mjs` reinstalls the wrapper inside workers for nested spawns.
- `node:module` and other runtime-specific built-ins must be lazy/dynamic in shared code.
- TypeScript `paths` are type-level configuration but tsx/Deno may honor them at runtime; avoid aliases that resolve to declaration files.
