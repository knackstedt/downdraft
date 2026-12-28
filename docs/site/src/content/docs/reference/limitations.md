---
title: Known Limitations
description: Documented gaps and footguns — accessibility, plugin isolation, platform coverage, footgun-prone APIs
---

This page lists gaps and sharp edges that are architectural or not yet
implemented — things to know before committing to the engine.

## Accessibility

App UI (html-ui, world-space OSR panels) renders to GPU textures — there is
**no DOM and therefore no accessibility tree**. Screen readers, focus
traversal for assistive tech, and OS-level text-input services (IME on some
paths) are not wired. Keyboard/controller navigation inside documents exists
(`html-ui-kit` nav router, virtual cursor, OSK), but AT-SPI/UIA/NSAccessibility
integration is a known gap with no current implementation.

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
- **Single primary window.** `AppWindow.create` opens secondary windows,
  but the process-oriented primary boot path means document-style multi-window
  apps (one OS window per document) aren't a first-class shape yet.
- **No taskbar progress / dock badge**, no file-association or URL-scheme
  registration in the packaging pipeline yet.
- **IME is commit-only** — editable focus arms native text input and
  anchors the candidate window, but preedit/marked text isn't rendered.

## Feature implementation gaps

These APIs exist but have incomplete implementations today:

- **Spatial audio attenuation is not implemented.** Sources and listeners
  carry positions and distance-model fields, but the Kira backend does not
  yet compute distance attenuation or automatic panning from them. Apps can
  still set volume/pan explicitly. Mixer effects are also stubbed in the
  Kira backend (`addEffect` returns `-1`).
- **The core particle GPU-compute path is not a complete rendering path.**
  `useGPUCompute: true` updates GPU state but the stock renderer reads the
  CPU particle buffer, so compute-only particles do not appear. Use the CPU
  simulation path or treat the compute passes as building blocks (the
  `weatherfx` library has the complete GPU implementation).
- **Animation transition `exitTime` is metadata only.** It is stored on
  transitions but not evaluated by the state machine.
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
