---
title: Packaging
description: How apps become standalone binaries, desktop packages, and Android APKs
---

DownDraft apps package to genuinely native artifacts — no Electron, no WebView shell. Three scripts in `packages/cli/scripts/` cover the targets, all driven through `draft release`:

| Script | Target | Output |
|---|---|---|
| `package-native.mjs` | single-file executable | bun-compiled binary + `native/` + `dd-assets/` |
| `package-desktop.mjs` | Linux desktop | uniform appdir → `dir`/`deb`/`appimage`/`flatpak`/`rpm` |
| `package-mobile.mjs` | Android | APK with embedded Node (`libnode`) |

## Shared bundling contract

All three scripts apply the same compile-pass transforms — keep them in sync when changing one:

- **`new Worker(new URL("x.ts", import.meta.url))`** — worker entrypoints are discovered to a fixpoint (workers spawning workers) and embedded as extra entrypoints; specifiers are rewritten to the module's `/$bunfs/root/<repo-rel>.js` path (or extracted-file equivalent) so they resolve inside the artifact.
- **`new URL("asset.png", import.meta.url)`** (non-script) — rewritten to a `file://` URL in the staged `dd-assets/` tree.
- **`import.meta.glob(...)`** — rewritten to `createGlob(<repo-rel-dir>)`, which maps onto `dd-assets` in packaged builds.
- **`import.meta.dir` / `.dirname` / `.url`** — rewritten per module to its baked-in source-relative path; in compiled binaries every module would otherwise report the same `/$bunfs/root`.
- **`?raw` / `.wgsl` / `?url` imports** — mirrored by a build-time plugin because `Bun.build` resolves modules on disk before runtime `Bun.plugin` loaders would fire.
- **AOT-safe injected glue** — `bun compile` type-checks each module under its own module system, so preludes avoid `import` statements (`process.getBuiltinModule` works in both ESM and CJS) and emit ESM or CJS syntax per the target file's module type.
- **MCP stripping** — unless `--mcp` is passed, the `__DD_MCP_STRIP__` define compiles the in-process MCP automation endpoint out as dead code. Even with `--mcp`, the endpoint stays off at runtime unless `DOWNDRAFT_MCP=1`.

## package-native.mjs — the compiled binary

`bun build --compile` produces one self-contained executable plus a staged runtime tree:

```
<outfile>                  compiled binary
<outdir>/native/*.so       platform lib + engine cdylibs (dlopen'd at runtime)
<outdir>/dd-assets/…       ?url imports + glob-matched asset files
```

Key flags: `--target=win|linux|mac` (cross-compile), `--mode=dev|debug|prod` (prod minifies), `--product-name`/`--product-version`/`--icon` (Windows PE branding).

### Bytecode embedding (default)

Pre-compiled bytecode is embedded in the bun binary **by default** — ~15–20% faster cold boot at ~9% size cost (measured on desktop-demo and salticus). `--no-bytecode` opts out; the bare `--bytecode` flag is a compatibility no-op. Cross-compiled bytecode caches are portable since bun 1.5.0 (oven-sh/bun#40270).

### `--aot` (experimental)

Bun's ahead-of-time machine-code compiler is an opt-in floored at bun 1.5.0 — the version verified end-to-end on the GPU-direct FFI-in-worker workload. Real constraints:

- **no cross-compile** — Windows/macOS releases need native runners or stay on bytecode;
- the whole module graph must type-check;
- `--aot` implies no bytecode;
- on Linux the AOT runtime's `PR_SET_MDWE` hardening refuses new executable memory, so in-process GPU driver JITs break: Mesa llvmpipe/lavapipe **crash**, NVIDIA recovers with nonfatal `JIT session error` warnings. AOT output is **hardware-GPU-only** until upstream provides an MDWE opt-out (oven-sh/bun#51324).

Measured on salticus (5 alternating runs, NVIDIA): vs bytecode, AOT boots ~2.5% faster, uses ~10% less workload CPU and ~13% less settled RSS at ~61% of the binary size with identical interaction latency — bytecode remains the better risk/benefit default; AOT is for hardware-only deployments. The earlier segfault attribution (oven-sh/bun#51201) was withdrawn: that crash was a downstream vello cdylib ABI mismatch, not a bun defect.

## package-desktop.mjs — Linux desktop

Runtime matrix per `--runtime`:

| Runtime | What ships |
|---|---|
| `bun` | one self-contained compiled executable (delegates to package-native) |
| `node` | emitted `.mjs` bundle tree + shipped node binary at appdir root + relocatable launcher script |
| `deno` | emitted `.mjs` bundle tree + shipped deno binary + launcher (deno compile can't embed workers-at-absolute-paths) |

The **appdir layout is identical across runtimes** so all downstream resolution (lib-paths, dd-assets, workers, app-native addons) is uniform, anchoring on `dirname(process.execPath)`:

```
<exe>                 compiled binary (bun) or launcher script (node/deno)
node|deno             runtime binary (emit runtimes only)
bundle/               emitted .mjs tree + index.js + package.json
bundle/node_modules/  koffi + @koromix/koffi-<plat> prebuild (node)
native/               libdowndraft_*.so + app-native dist/<plat>/* (incl. .node addons)
dd-assets/            staged assets
```

The node/deno entry shim calls `enableCompileCache()` before the dynamic entry import (node ≥ 22.8; feature-detected no-op elsewhere) so warm starts skip recompiling the whole graph. The launcher sets `DD_APP_ID`, `DOWNDRAFT_PACKAGED`, `DOWNDRAFT_BUNDLE_DIR`, and `DD_APP_ICON`.

Formats: `dir` (verbatim appdir), `deb` (dpkg-deb), `appimage` (appimagetool, downloaded+cached on demand), `flatpak` (generated manifest + flatpak-builder), `rpm` (rpmbuild from a generated spec). Desktop package configuration lives in the app's `package.json` `build` block (`appId`, `productName`, `icon`, `linux.target`, per-format sections).

## package-mobile.mjs — Android APK

Produces a no-WebView APK:

```
lib/<abi>/libdowndraft_android.so   shell (winit loop + shim ABI exports)
lib/<abi>/libnode.so                embedded Node (packages/node-mobile)
lib/<abi>/libdowndraft_*.so         optional engine cdylibs
assets/bundle/index.js              ESM entry shim
assets/bundle/<repo-rel>/*.mjs      bundled app + worker modules
assets/bundle/node_modules/koffi    FFI (+ @koromix/koffi-android-*)
assets/bundle/dd-assets/            staged assets
assets/bundle/manifest.txt          extraction manifest
```

The shell extracts `assets/bundle/` into the app-internal data path, sets `DOWNDRAFT_BUNDLE_DIR`, and calls `node::Start("index.js")`. APK assembly uses Android build-tools directly (aapt2 → zipalign → apksigner debug sign) — `hasCode=false`, no dex or Gradle required. `import.meta.env.*` Vite-isms are statically defined because `import.meta.env` doesn't exist under libnode. See [Android Port](/architecture/android/) for the runtime architecture.

## Artifact provenance

Native libraries staged into packages come from the same resolution chain as dev: npm optional dependencies (`@downdraft/native-<platform>-<arch>`), `bun run fetch:native` release downloads, or local Cargo builds. Standalone packaging outside the monorepo probes engine cdylibs inside the installed `@downdraft/engine` package, so published `@downdraft/cli` installs package correctly without the repo tree.
