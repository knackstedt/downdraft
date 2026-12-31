---
title: Packaging & Distribution
description: Shipping an app — draft release, the runtime matrix (bun/node/deno), linux formats (dir/deb/rpm/AppImage/Flatpak), the package.json build block, and native artifact staging
---

`draft release` is the unified build + package pipeline. On Linux it runs
a native desktop packager (`packages/cli/scripts/package-desktop.mjs`)
that produces real distribution formats — not just a bare binary. The
legacy `build`, `dist`, `export`, `mobile`, and `build-apps` commands were
removed; the [CLI reference](/reference/cli/) maps them to their `release`
replacements.

## Quick start

```bash
# Staged app dir only (what you'd debug) — ./<exe> runs in place
draft release --target=linux --format=dir

# Everything, every runtime
draft release --target=linux --runtime=all --format=deb,rpm,appimage,flatpak

# A single pinned combination, driven by package.json
draft release --target=linux

# Android (native winit+wgpu shell + embedded libnode)
draft release --target=android
```

```
draft release [--app=<name>] [--apps=<csv>] [--target=<win|linux|mac|android|all>]
              [--stage=<build|package|release>] [--mode=<dev|debug|prod>]
              [--runtime=<bun|node|deno|all>] [--format=<csv>]
              [--out=<dir>] [--mcp] [--no-bytecode] [--verbose]
```

All stages compile the same artifact via `scripts/package-native.mjs`.
`--mcp` retains the MCP automation endpoint in the packaged binary (stripped
by default via the `__DD_MCP_STRIP__` define — dead-code eliminated).

## The runtime matrix

`--runtime` selects the JS host embedded in the package (`bun` / `node` /
`deno` / `all`). The produced appdir is identical in shape across runtimes —
everything resolves relative to `dirname(process.execPath)`:

```
<exe>            compiled binary (bun) or launcher script (node/deno)
node | deno      shipped runtime binary (emit runtimes only)
bundle/          emitted .mjs tree + index.js + node_modules/ (koffi)
native/          engine libdowndraft_*.so + app-native .so/.node
dd-assets/       ?url / new URL / import.meta.glob staged payloads
```

| `--runtime` | What `<exe>` is | Notes |
|---|---|---|
| `bun` | `bun build --compile` binary (delegates to `package-native.mjs`) | Single self-contained executable; `$bunfs`-embedded bundle. |
| `node` | Shell launcher → `node bundle/index.js` | Ships a Node binary + emitted `.mjs` tree + `koffi`/`@koromix/koffi-linux-*` in `bundle/node_modules/`. Browser-style `Worker` is polyfilled. |
| `deno` | Shell launcher → `deno run -A bundle/index.js` | Ships a Deno binary + emitted `.mjs` tree. `deno compile` isn't used — it can't anchor the asset/worker tree. |
| `all` | One appdir per runtime | Convenience expansion for release matrices. |

`node`/`deno` runtimes are **linux-only today** — win/mac targets still
produce bun binaries (a warning is printed).

### Bytecode embedding (bun runtime)

Bytecode embedding is the **default** for `bun`-runtime packages:
pre-compiled bytecode ships inside the binary (~15-20% faster cold boot at
a small size increase). `--no-bytecode` opts out (smaller binary, slower
cold start); the bare `--bytecode` flag is a no-op kept for compatibility.
Cross-compiled bytecode caches are portable since bun 1.5.0. The node/deno
bundle trees get the analogous optimization through V8's compile cache,
enabled by the emitted `bundle/index.js` shim.

## The `build` block

Desktop package configuration lives in the app's `package.json` under the `build` key. CLI
flags override it per invocation.

**On Linux, `build.appId` becomes the `.desktop` filename.** Pass the same
value as `desktopAppId` to `runNativeAppModule` (and mirror it in
`native.desktopAppId` in `downdraft.config.json` so the dev-shell early host
matches) — the runtime Wayland `app_id` / X11 `WM_CLASS` then matches the
desktop entry exactly, which is what links the running window to its
launcher icon and grouping. Keep the storage `appId` stable independently of
this packaging id.

```jsonc
{
  "name": "my-app",
  "version": "0.1.0",
  "build": {
    "appId": "com.studio.myapp",
    "productName": "My App",
    "runtime": "node",                  // default for --runtime
    "executableName": "my-app",
    "icon": "assets/icon.png",
    "files": ["README.md", "LICENSE"],  // copied into the appdir root
    "linux": {
      "target": ["deb", "rpm", "AppImage", "flatpak"],  // default for --format
      "category": "App",
      "maintainer": "Studio <hello@studio.example>",
      "synopsis": "Short launcher description",
      "description": "Longer package description",
      "icon": "assets/icon-256.png"
    },
    "deb": {
      "section": "apps",
      "priority": "optional",
      "depends": ["libc6", "libstdc++6", "libvulkan1"]
    },
    "rpm": {
      "license": "Proprietary",
      "release": "1%{?dist}",
      "depends": ["glibc", "libstdc++", "vulkan-loader"]
    },
    "flatpak": {
      "runtime": "org.freedesktop.Platform",
      "runtimeVersion": "25.08",
      "sdk": "org.freedesktop.Sdk",
      "finishArgs": [
        "--socket=wayland", "--socket=fallback-x11", "--share=ipc",
        "--device=dri", "--socket=pulseaudio",
        "--filesystem=home", "--share=network"
      ]
    }
  }
}
```

## URL schemes and file associations

`build.protocols` and `build.fileAssociations` follow electron-builder's
metadata shape:

```jsonc
{
  "build": {
    "protocols": [{ "schemes": ["myapp"] }],
    "fileAssociations": [{
      "ext": "ddscene",
      "name": "Scene",
      "mimeType": "application/x-ddscene"  // optional for private formats
    }]
  }
}
```

Linux installable formats (deb/rpm/AppImage/Flatpak) turn both declarations
into the `.desktop` entry's `MimeType=` list:
`x-scheme-handler/myapp` plus each association MIME type. Private
`application/x-*` types also emit a shared-mime-info XML package with the
`*.ext` glob so file managers can recognize the format. Association-opened
files and scheme URLs are passed in argv (`%U`) and surface through
`downdraft.getLaunchContext()` / `onLaunchInputs()`.

Windows single-binary packages have no installer transaction in which to
register handlers, so `package-native.mjs` emits
`<exe>.integrations.reg` beside the executable. It contains per-user HKCU
URL-scheme and ProgID/file-extension entries; an installer can import it, or
an app can use the runtime `downdraft.registerUrlScheme` /
`registerFileType` APIs on first run.

macOS URL schemes and document types are deliberately absent today: durable
macOS registration belongs in `Info.plist`, and the current macOS package is
a bare executable rather than a `.app` bundle.

Flatpak note: the declarations are packaged into the exported desktop/MIME
metadata, but runtime registration APIs write per-user host state and are
not a substitute for portal/desktop-entry integration inside a sandbox.

## Formats

### `dir`

The staged appdir verbatim — the intermediate every other format wraps, and
the fastest way to smoke-test a package (`./<exe>` runs in place).

### `deb`

`dpkg-deb` output installing to `/usr/lib/<exe>` with a `/usr/bin` symlink,
freedesktop `.desktop` entry, hicolor icon set (48/128/256, resized via
`jimp`), and AppStream metainfo. `DEBIAN/control` fields come from
`build.linux`/`build.deb`.

### `rpm`

Same payload layout as deb, assembled with `rpmbuild` from a generated
`.spec` + tarball `Source0`. Version strings can't contain `-` in rpm —
the packager rewrites them with `~` (rpm's "sorts before" marker).
`build.rpm` carries `license`, `release`, and `depends` (default:
`glibc, libstdc++, vulkan-loader`).

### `appimage`

AppDir + `AppRun` → `appimagetool`. The tool is downloaded on first use to
`~/.cache/downdraft/tools/` (and its own runtime blob on first build). No
FUSE is required — both appimagetool and the produced AppImage run via
`APPIMAGE_EXTRACT_AND_RUN`/`--appimage-extract-and-run`.

### `flatpak`

Generates a manifest and runs `flatpak-builder` + `flatpak build-bundle`.
Defaults: `org.freedesktop.Platform` 25.08 / `org.freedesktop.Sdk`; sandbox
permissions via `build.flatpak.finishArgs` (default grants wayland+x11, IPC,
GPU, audio, home fs, network).

Two flatpak-specific rules to know:

- **Icons must be named `<appId>.png`** — flatpak only exports icons whose
  basename matches the app-id. The packager handles this; if you see
  "non-allowed export filename" warnings, the icon name is wrong.
- **`strip` must stay off for compiled binaries** — `bun build --compile`
  appends the bundle past the ELF sections and `strip` silently deletes it,
  degrading the app to a bare `bun` CLI. The generated manifest sets
  `build-options: { strip: false }` — keep it if you hand-edit the manifest.

## Native artifact staging

App-owned Rust artifacts in `<app>/native/dist/<platform>-<arch>/` are
staged into `native/` beside the engine cdylibs — both `.so`/`.dll`/`.dylib`
(C-ABI FFI) and `.node` (napi-rs) files. `.node` addons load under all
three desktop runtimes (Node natively, Bun's napi impl, Deno's node-api
layer). See [Native Modules (Rust)](/guides/native-modules/) for the
crate-side conventions and the Android staging layout.

Windows binaries are stamped with version info and icons by
`package-native.mjs` via `resedit` (in-place `.rsrc` regeneration — the
`.bun` trailer is preserved).

## Builder requirements

| Format | Required tool |
|---|---|
| `dir` | none (bundled with the engine) |
| `deb` | `dpkg-deb` |
| `rpm` | `rpmbuild` (`apt install rpm`) |
| `appimage` | none — `appimagetool` auto-downloads on first use |
| `flatpak` | `flatpak-builder` + a Flatpak runtime/SDK matching `build.flatpak.runtimeVersion` |

## Verifying a package

`dir` and extracted `.deb`/`.rpm` trees run in place. For AppImage without
FUSE use `./MyApp.AppImage --appimage-extract-and-run`. Flatpak bundles
install per-user (`flatpak install --user <bundle>`) and run via
`flatpak run <appId>`.

## Asset-glob staging details

Asset staging scans source for `import.meta.glob("pat")`, `_glob("pat")`,
`globAssets("pat")`, and `createGlob(dir)("pat")` in all three packagers.
`globAssets(pattern, import.meta)` receives the *raw* `import.meta` — its
`meta.dir` is not rewritten, so headless/packaged code without the native
host's `__nativeGlob` should use `createGlob(import.meta.dir)` (the
`import.meta.dir` expression IS rewritten to the staged dd-assets dir).
Under the dev `ModuleRunner`, `import.meta.glob` exists on every meta
object but is a **throwing stub** (only literal call sites get statically
replaced) — `globAssets` tolerates the throw and falls through to the
filesystem glob, and `__nativeGlob` is not yet installed when
module-top-level `globAssets` calls run (`installAssetGlob` fires inside
`createNativeHost`, after the entry graph evaluates).

## CI coverage

`dev/apps/packaging-smoke/` is a tracked fixture standing in for "an app"
(real apps are separate repos) — its `DD_PACKAGING_SMOKE=1` env var runs
the packaged entry headless (worker roundtrip, `createGlob` asset staging,
`new URL(...)` asset refs) and prints `DD_SMOKE_OK`.
`.github/workflows/packaging.yml` builds and launches the format × runtime
matrix on every push/PR; flatpak needs `flatpak` + `flatpak-builder` and a
`--user` Flathub install of `org.freedesktop.Platform//25.08` +
`org.freedesktop.Sdk//25.08`.
