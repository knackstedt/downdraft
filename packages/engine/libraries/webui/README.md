# `@downdraft/engine/libraries/webui` — heavyweight browser-backed UI tier

A real web engine behind the shared `dd_webui_*` C ABI, for app UI that
needs a full DOM, JavaScript, modern web APIs, and complex pages Blitz
can't render yet. **Blitz (`modules/html-ui`) remains the canonical
lightweight UI** — this tier is opt-in per view and ships as optional
native dependencies so apps that don't use it pay nothing.

## Backends

| Backend | Engine | Targets | Notes |
|---|---|---|---|
| `cef` | Chromium (CEF) | linux, win32, darwin | Multiprocess; ships a `downdraft_cef_helper` subprocess binary + a ~300MB runtime tree |
| `wpe` | WebKit (embedded) | linux, android | `wpe-fdo` SHM exportable backend; the only real-browser option on Android |
| — | WKWebView | iOS | **Future target.** Overlay/airspace compositing only (no texture path), jitless-class JS performance — iOS forbids both subprocess renderers and JIT for third-party code |

One ABI, two cdylibs:

- `libdowndraft_webui_cef` — desktop Chromium via CEF windowless/OSR
- `libdowndraft_webui_wpe` — embedded WebKit via WPEPlatform headless

Both produce BGRA8 frames with dirty-rect tracking and expose the same
view lifecycle / input / JS-bridge / crash-status surface.

## Backend selection

Precedence (first match wins):

1. `createWebUi({ backend: "cef" | "wpe" })` — per-module explicit choice
2. `DD_WEBUI_BACKEND` env (`cef` | `wpe` | `none` | `auto`)
3. `webui.backend` in `downdraft.config.json` — `draft dev`/`draft release`
   read it and export `DD_WEBUI_BACKEND` into the spawned shell
4. `--webui=` CLI flag (same mechanism — forwarded into env / packagers)
5. Platform default — `cef` on desktop, `wpe` on android

`none` disables the tier entirely. On Linux both backends can be staged
side by side: `DD_WEBUI_BACKEND=wpe` (or `createWebUi({backend:"wpe"})`)
runs the WPE build against the same assertions as CEF — this is how the
Android path gets exercised on a dev box.

## Installing the optional CEF runtime

CEF is deliberately **not** in the core `@downdraft/native-*` download:
Chromium is large, and most applications never embed a browser view. Apps
that use CEF-backed webui views opt in by depending on the meta package:

```sh
bun add @downdraft/webui-cef
```

That package carries no Chromium payload itself. Its optional dependencies
select `@downdraft/native-webui-cef-linux-x64`,
`@downdraft/native-webui-cef-linux-arm64`, or
`@downdraft/native-webui-cef-win32-x64`; unsupported platforms skip the
implementation package. The runtime package contains the backend cdylib
(`libdowndraft_webui_cef.so`/`downdraft_webui_cef.dll`), the subprocess
helper, `libcef`, and the Chromium resource tree beside one another. Linux
uses the cdylib's `$ORIGIN` rpath; Windows delay-loads `libcef.dll` and
preloads it by absolute path with the altered DLL search path. If the
package is absent, webui continues to degrade gracefully and `createWebUi`
reports the tier as unavailable.

`draft release` detects the installed Linux/Windows implementation package
and copies the complete runtime into the packaged app's sibling `native/`
directory, so CEF-backed packaged apps are self-contained (helper, Chromium
resources, and SwiftShader/Vulkan loader files included). macOS currently
has no implementation package and therefore no CEF-backed webui tier.

Windows ARM64 is a documented follow-up rather than a CEF-specific blocker:
the `windowsarm64` CEF fetch/staging mappings are already present, but
downdraft first needs the core `aarch64-pc-windows-msvc` target, a
`@downdraft/native-win32-arm64` package, CI coverage, and runtime validation.
Once that core platform exists, `@downdraft/native-webui-cef-win32-arm64`
can reuse the same optional-runtime pipeline. It is omitted until there is a
concrete consumer because it needs separate end-to-end validation.

## ABI (`dd_webui_*`)

Implemented identically by both cdylibs; bound once in
`src/webui-ffi.ts` (`WEBUI_SPEC`).

- **Lifecycle**: `global_init(opts_json)` / `global_shutdown` /
  `create(opts_json, w, h, scale)` / `destroy`
- **Content**: `load_url` / `set_content` / `resize` / `navigate`
  (back/forward/reload/stop) / `set_zoom` / `set_focus` / `set_interactive`
- **JS bridge**: `eval(req_id, js)` → `{t:"eval"}` events;
  `post_message(json)` → `globalThis.downdraft`; `poll_events` drains
  message/eval/console/cursor/status/nav events as a JSON array
- **Input**: `input_pointer` / `input_wheel` / `input_key` / `input_touch`
  / `input_ime` — view-local logical px, ABI button numbering
  (`0=none 1=left 2=middle 3=right`); `input_pointer` type `3` is a
  hover-leave notification
- **Browser behavior**: opaque browser-style document backgrounds by
  default (`transparent` is an explicit overlay opt-in), disk-backed
  profiles/session cookies, navigation events with `canBack`/`canFwd`/
  `loading`, browser hover cursors, and pressed-button state on pointer
  motion (required for drag text selection)
- **Media emulation**: optional `dd_webui_set_color_scheme` extension —
  `0=system/no override 1=light 2=dark`. The JS binding probes it separately
  so older backend artifacts remain loadable
- **Frames**: `take_frame` (dirty-union u64 + pixel pull) / `frame_rect` /
  `pixels` / `dimensions` / `pixel_format` — plus the shared-memory
  channel `buf_needed` / `bind_frame_buf` / `frame_into` /
  `refresh_into` using the same 64-byte seqlock header + 256-aligned
  rows as `dd_osr_*`
- **Status**: `status` / `crash_count` / `recover` / `set_crash_policy`
  — both engines are multiprocess; renderer crashes map to
  crashed/recovering/failed
- **Hit test**: `hit_test(x, y)` — alpha-based inside the view rect

Packed frame rect `u64`: `x<<48 | y<<32 | w<<16 | h` (same encoding as
`dd_osr_frame_rect`).

## Page-side bridge contract

Each backend injects a small `globalThis.downdraft` object into every view:

```ts
globalThis.downdraft.postMessage(payload)     // → {t:"message"} host event
globalThis.downdraft.onMessage((payload))     // ← host postMessage delivery
```

CEF implements it over `CefProcessMessage` (render-process helper +
V8 context bridge); WPE over `WebKitUserContentManager` script messages.
Console output surfaces as `{t:"console"}` events; `console.*` in the
page reaches `onConsole` subscribers on the host.

### Backend capability notes

The ABI and module API are uniform, but two browser-integration hooks are
currently CEF-only in practice: per-view `prefers-color-scheme` emulation
(through CDP `Emulation.setEmulatedMedia`) and hover-cursor notifications.
WebKitGTK/WPE does not expose equivalent embedder hooks on the headless
exportable path; `setColorScheme` degrades to a no-op there and the host
cursor remains unchanged. WPE also does not currently enter drag-selection
mode in exportable views even though the backend forwards pressed-button
motion modifiers. These are backend gaps, not module-contract differences;
keyboard selection, click/input routing, wheel scrolling, navigation events,
and X1/X2 history routing work on both backends.

## Runtime staging

- **CEF**: `scripts/fetch-cef.mjs` downloads the pinned
  `cef_binary_*_minimal` distribution into
  `vendor/cef/<version>/cef_<os>_<arch>/` (`Release/` + `Resources/` +
  `include/` merged). The pin must match the `cef` crate's expected
  version — see `native-cef/Cargo.toml`. `build-native.mjs` copies the
  runtime entries beside the cdylib and strips the staged `libcef.so`
  copy; release packaging then emits a separate
  `downdraft-webui-cef-<plat>.tar.gz` artifact for the optional npm
  runtime packages rather than inflating the core native bundle.
- **WPE (linux)**: `scripts/fetch-wpe.mjs` downloads the Debian trixie
  package closure (`libwpewebkit-2.0`, `libwpe`, `wpebackend-fdo`,
  GLib/soup/GStreamer + transitive deps, the WPEWebProcess/WPENetworkProcess
  libexec set, headers) into `vendor/wpe-linux-x64/` — minutes, not a
  WebKit source build. The trixie libs need only GLIBC ≤ 2.38 (noble has
  2.39), so they run natively on the dev host.
- **WPE (android)**: wpe-android Maven artifacts — Phase 5
  (`scripts/fetch-wpe-android.mjs`) plus dex/service manifest glue in
  `package-mobile.mjs`.

### Running WPE locally — `scripts/run-wpe.sh`

Debian's `libWPEWebKit` spawns `WPEWebProcess` / `WPENetworkProcess` /
`WPEGPUProcess` from a path baked in at build time
(`/usr/lib/x86_64-linux-gnu/wpe-webkit-2.0`), and no
`WEBKIT_EXEC_PATH`-style override exists. `scripts/run-wpe.sh` wraps any
command in a user+mount namespace (`unshare -rm --propagation private`)
with read-only **overlay** mounts merging the staged `libexec/` and
`share/` trees over the system dirs — nothing is created on the host:

```sh
scripts/run-wpe.sh <wpe-dist-dir> <command...>
# e.g.
packages/engine/libraries/webui/scripts/run-wpe.sh \
  packages/engine/libraries/webui/native-wpe/dist/linux-x64 \
  bun packages/engine/libraries/webui/webui-spike.ts wpe
```

Two env knobs matter (both set by the launcher / `global_init`):
`WPE_BACKEND_LIBRARY` names the wpe-loader impl lib
(`libWPEBackend-fdo-1.0.so` — the default `libWPEBackend-default.so`
doesn't exist), and `LD_LIBRARY_PATH` must cover the vendored `lib/` for
the spawned subprocesses (our cdylib itself resolves via an
old-style `DT_RPATH` `$ORIGIN/lib`, which the loader applies
transitively — that's why no patchelf pass is needed).

Rendering is `wpe_view_backend_exportable_fdo` in SHM mode
(`wpe_fdo_initialize_shm`): the WebProcess hands out `wl_shm_buffer`s
which we copy into the shared frame buffer, release, and frame-complete.
Frames arrive whole-surface (WPE does no partial damage at this layer),
so `frameRect()` reports full-view rects.

`vendor/` is gitignored — runtimes are fetched per machine/CI.

## Crate layout

```
libraries/webui/
  native-common/   shared rlib — frame buf, dirty rect, event queue,
                   view registry, ViewCore, packed-rect encoding
  native-cef/      cdylib (CEF) + [[bin]] downdraft_cef_helper
  native-wpe/      cdylib (WPE) — linux + android targets
  src/             webui-ffi.ts (WebUIView, loadWebUiLib,
                   resolveWebUiBackend) + types.ts (WebUiHostBridge…)
  scripts/         fetch-cef.mjs, fetch-wpe.mjs, run-wpe.sh
  vendor/          fetched runtimes (gitignored)
  webui-spike.ts   identical assertion battery run against any backend
```

## Usage (renderer side)

```ts
import { createWebUi } from "@downdraft/engine/modules/webui";

createWebUi({
  backend: "cef",            // optional override
  build: (ui) => {
    if (!ui.available) return;
    ui.mount({
      rect: { x: 40, y: 40, w: 640, h: 480 },
      url: "https://…",      // or html: "<!doctype html>…"
      // Browser-like defaults: opaque viewport, persistent per-app profile,
      // display-refresh painting, host prefers-color-scheme propagation.
      // transparent: true is only for deliberate overlay compositing.
      onNav: (nav) => { /* url/canBack/canFwd/loading for an address bar */ },
      onMessage: (payload) => { /* page → host */ },
      onConsole: (lvl, text) => { /* console.* */ },
    }).then((view) => {
      view?.postMessage({ hello: true });
      view?.eval("1 + 1").then(console.log);
    });
  },
});
```

Panels composite screen-space via `PanelBlitPass` (same as Blitz
panels) at UI input priority. `isPointerOverUI()` tells the app when a
pointer is over an interactive view.

## Verification

`webui-spike.ts` runs the same assertion battery against any backend —
frames, dirty-rect cadence, eval round trip, console capture, resize,
hit test, destroy/recreate:

```sh
bun packages/engine/libraries/webui/webui-spike.ts        # cef
bun packages/engine/libraries/webui/webui-spike.ts wpe    # wpe
```

The Android path is validated on-device via `draft release
--target=android --webui=wpe` + adb. `test-android/` packages a
NativeActivity harness running the same 18-check battery
(`WEBUI-TEST ALL PASS — 18/18` in logcat).

Android frame delivery has two paths, selected automatically: when the
host app's winit window is up, each committed `AHardwareBuffer` is posted
into an `ASurfaceControl` layer via `ASurfaceTransaction` with real
SurfaceFlinger acquire/release fences (the same pacing contract the
vendor's `WKWebView` uses — `frameComplete` on transaction completion,
`releaseBuffer` on release-fence signal); the activity's `ANativeWindow`
is reached through `dd_android_activity_window` in
`libdowndraft_android.so`. Without a window (headless harness), frames
fall back to a direct `AHardwareBuffer_lock` + `pullFrame` copy, which is
fully reliable for offscreen use. A per-view ~60 Hz GLib tick also
dispatches `frame_displayed` so the WebProcess's display-refresh monitor
keeps scheduling repaints in unfocused/offscreen views.
