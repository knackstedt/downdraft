---
title: Known Limitations
description: Documented gaps and footguns — accessibility, plugin isolation, platform coverage, footgun-prone APIs
---

This page lists gaps and sharp edges that are architectural or not yet
implemented — things to know before committing to the engine.

## Accessibility

App UI (html-ui, world-space OSR panels) renders to GPU textures, but it is
no longer semantic-less: on all three desktop platforms html-ui can expose
panel documents through AccessKit. Linux uses AT-SPI through the optional
`libdowndraft_accessibility` cdylib; Windows uses UI Automation and macOS
uses NSAccessibility through adapters compiled into the core platform
library (they must subclass the window before it is first shown). The bridge
composes mounted panels into one window tree and routes basic actions
(click, focus/blur, scroll-into-view/offset, and text `setValue`) back into
the documents.

This is still not full accessibility parity: Android Accessibility is not
implemented; text runs do not yet carry precise per-glyph/selection geometry;
CSS transforms are not represented in exposed bounds; and custom canvas/WebUI
content remains opaque unless that tier provides its own accessibility tree;
the separate world-space `modules/native-osr` panel stack is not bridged yet.
Windows/macOS do not report assistive-technology disconnection through the
AccessKit adapters, so once activated there extraction remains enabled for
the process lifetime. Keyboard/controller navigation inside documents exists
independently (`html-ui-kit` nav router, virtual cursor, OSK).

## Plugin isolation

Only `wasm` and `quickjs` plugin formats are hard-isolated. `worker-js`
plugins run as ordinary worker threads in the host JS runtime — globals are
stripped on a best-effort basis, but plugin code can still reach `node:fs`,
FFI, and the network unless the runtime itself is launched restricted. See
[Plugins](/guides/plugins/) for the full model.

## Platform coverage

- CI typechecks/lints/tests on Linux; native cdylibs are built for
  linux/win/mac (+android) by `native.yml` on release tags, and PR CI runs a
  cross-platform smoke suite (cli args, MCP transport, persistence) on
  Windows and macOS runners.
- The full packaging matrix (`dir`/`deb`/`appimage`/`flatpak`/`rpm` ×
  bun/node/deno) is exercised on Linux; `node`/`deno` embedded-runtime
  packaging is Linux-only today — win/mac compile to Bun binaries.
- Web UI backends: `cef` is the desktop default; `wpe` targets Linux/Android.
- The GLES/virgl backend (`DOWNDRAFT_GPU_BACKEND=gl`) is experimental:
  Wayland presentation works, but surface usages are clamped, view-format
  reinterpretation is dropped (gamma shift on srgb views),
  `captureScreenshot` is unavailable (no `COPY_SRC`), and feature coverage
  is narrower than Vulkan.

## GPU & software rendering

WebGPU is required — there is no WebGL2 fallback (the engine depends on
bindless arrays, storage buffers, compute passes, and GBuffer MRT). Machines
without a working Vulkan/Metal/DX12 driver are served by the **software
adapter** (llvmpipe/lavapipe — the "swiftshader" path), which the default
`auto` adapter policy falls back to automatically. Software rendering is
correct but slow: it is a CI/testing/degraded-mode path, not a performance
target. Apps that would rather fail than degrade set
`"gpu": { "mode": "performance" }` in `downdraft.config.json`; see
[Configuration](/reference/configuration/) for the full policy.

## Desktop-app gaps

The desktop surface (windows, menus, tray, dialogs, settings — see
[Desktop Applications](/guides/desktop-apps/)) has these known edges:

- **Linux app menus render in-window.** muda's GTK backend needs a
  `gtk::Window` our winit surface can't provide, so `downdraft.setMenu`
  returns `"inwindow"` on Linux and the app renders the html-ui kit
  `MenuBar` instead. Menu item ids land on the same `onMenuAction`
  channel either way.
- **Tray needs a StatusNotifierItem watcher on Linux.** The ksni backend
  is pure DBus (no GTK install needed), but a session without an SNI
  watcher (bare WM, minimal DE) makes `tray.create` return `false`.
  Flatpak packages need `--talk-name=org.kde.StatusNotifierWatcher`.
- **The primary window remains process-special.** Document-style apps use
  `DocumentWindowManager` with the primary hidden + omitted from the taskbar
  as a lifecycle anchor; user-visible documents are secondary windows. The
  manager covers close/quit lifecycle, but per-document state ownership and
  rendering each window's independent surface remain app responsibilities.
- **Badge/progress support is platform-asymmetric.** macOS supports dock
  badges but not the simple progress API; Windows supports taskbar progress
  but not numeric badges; Linux uses the best-effort Unity launcher DBus API
  and depends on the desktop shell listening for it.
- **macOS URL schemes/file associations are not available yet.** Durable
  macOS integration requires Info.plist declarations inside a `.app` bundle,
  while current macOS packaging emits a bare executable. Windows/Linux have
  declarative packaging metadata plus per-user runtime registration.
- **Wayland global shortcuts are compositor-mediated.** Registration uses
  the XDG GlobalShortcuts portal; the compositor may show consent UI, deny a
  chord, or remap it asynchronously. A successful registration object is not
  proof the exact accelerator will fire, so apps need an in-app fallback.

## Feature implementation gaps

These APIs exist but have incomplete implementations today:

- **XR is browser-only and unsupported on the native runtime.** The
  `modules/xr` implementation is built around browser WebXR and
  `XRGPUBinding`; the native winit/wgpu host does not provide those APIs or
  an OpenXR backend. `XRModule.isSupported()`/`isAvailable()` return false
  on native and `enterVR()` fails explicitly.
- **`VideoTextureSource` is browser-only and unsupported on the native
  runtime.** It requires `HTMLVideoElement` plus
  `copyExternalImageToTexture`; the native host has neither a DOM video
  element nor a decoded-frame video pipeline yet. The constructor fails
  explicitly on native rather than surfacing a lower-level WebGPU upload
  error.
- **`draft debug` is a diagnostic shell, not an app launcher.** Use
  `draft dev` for interactive debugging or `draft release --mode=debug`
  for a debug build.

## Package size

Claims of "tens of megabytes" refer to **Bun-compiled** builds. A
Node-embedded package carries a ~100MB-class libnode/binary pair, roughly
double the Bun footprint. Android APKs embed libnode similarly.

## Footguns worth knowing

- **Swapchain frame retention**: on the native host, `getCurrentTexture()` is
  *not* idempotent — acquiring fabricates a frame and defeats dirty-tracking
  (blank-swapchain flashes). Renderers should use the renderer's
  `getFrameSurfaceTexture()`/`peekCurrentTexture()` path to *join* an
  in-flight frame rather than start one.
- **Rapier `.free()` ordering**: `world.free()`, collider/body `.free()`, and
  query-result `.free()` must happen in dependency order and never while a
  `world.step()` is pending on the same objects — the WASM instance traps
  ("Unreachable code") otherwise. `rapier-backend.ts` owns the correct
  ordering; prefer engine APIs over calling Rapier directly.
- **Shared WASM state in tests**: `bun test` must run with `--isolate` —
  without it, module/GC state shared across spec files corrupts the rapier
  WASM instance mid-step (this is why `bun run test` sets it).
- **AOT packaging is hardware-GPU-only**: `--aot` at the packager level is
  experimental, and on Linux the AOT runtime's `PR_SET_MDWE` hardening
  refuses new executable memory — in-process GPU driver JITs break under it
  (Mesa llvmpipe/lavapipe **crash**). Bytecode embedding is the default and
  the better risk/benefit tradeoff.
- **Deprecated command removals**: `draft build|dist|export|mobile|
  build-apps` are removed — use `draft release` stages (see
  [CLI reference](/reference/cli/)).
