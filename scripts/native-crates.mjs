// ============================================================================
// native-crates.mjs — shared registry of the shippable Rust cdylibs.
//
// Used by build-native.mjs (cargo build + staging), fetch-native.mjs
// (artifact bundle layout), and stage-native-packages.mjs (npm platform
// packages). Keep this in sync with the workspace members in root Cargo.toml.
//
// Not listed: downdraft-blitz-shell (rlib, linked into blitz-app — never
// shipped), bakeoff-blitz-ui (wasm testbed), raw-input (deleted input path).
// ============================================================================

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const CRATES = [
  {
    pkg: "downdraft-platform",
    lib: "downdraft_platform",
    dir: "packages/platform-native/native-rs",
    // Platform libs stage into packages/platform-native/native/<plat>-<arch>/
    // — the same dir the artifact bundle and npm platform packages feed.
    dest: "packages/platform-native/native",
    flatCopy: false,
    // Android: the platform rlib is statically linked into
    // libdowndraft_android.so (the shell) — a standalone platform .so would
    // carry a second copy of the event queue / window statics and is dead
    // weight in the APK.
    noAndroid: true,
  },
  // Optional controller backend (gilrs). Ships beside the platform lib; loads
  // lazily — missing libudev etc. must never block the main platform lib.
  {
    pkg: "downdraft-controller",
    lib: "downdraft_controller",
    dir: "packages/platform-native/native-controller",
    dest: "packages/platform-native/native",
    flatCopy: false,
  },
  // Optional OS-keychain backend (keyring). Same rationale as controller —
  // a missing session secret-service must not take the platform lib down.
  {
    pkg: "downdraft-secrets",
    lib: "downdraft_secrets",
    dir: "packages/platform-native/native-secrets",
    dest: "packages/platform-native/native",
    flatCopy: false,
  },
  // Optional AccessKit platform adapter (AT-SPI on Linux). Same isolation
  // rationale as secrets/controller — zbus must never block platform load.
  {
    pkg: "downdraft-accessibility",
    lib: "downdraft_accessibility",
    dir: "packages/platform-native/native-accessibility",
    dest: "packages/platform-native/native",
    flatCopy: false,
    // AT-SPI/accesskit_unix is Linux-only. Windows UIA and macOS
    // NSAccessibility instead live inside downdraft_platform because correct
    // subclassing must happen during window creation.
    targets: ["linux"],
  },
  { pkg: "downdraft-physics", lib: "downdraft_physics", dir: "packages/engine/libraries/physics-native/native", dest: "packages/engine/libraries/physics-native/native/dist", flatCopy: true },

  { pkg: "downdraft-blitz-osr", lib: "downdraft_blitz_osr", dir: "packages/engine/libraries/blitz-ui/native-osr", dest: "packages/engine/libraries/blitz-ui/native-osr/dist", flatCopy: true },

  { pkg: "downdraft-audio", lib: "downdraft_audio", dir: "packages/engine/libraries/audio-kira/native", dest: "packages/engine/libraries/audio-kira/native/dist", flatCopy: true },

  // WebUI backends — the heavyweight browser UI tier. Both implement the
  // same dd_webui_* ABI; the runtime picks a cdylib by backend resolution.
  // cef: desktop Chromium (needs the staged CEF runtime next to it — see
  //   libraries/webui/scripts/fetch-cef.mjs). Also emits a helper
  //   render-process binary staged via `bins`.
  // wpe: embedded WebKit — linux dev/testing + the android backend.
  // `targets` restricts which nodePlat families a crate builds for — a wpe
  // cross-build for win32 would fail on missing glib, so it never tries.
  {
    pkg: "downdraft-webui-cef",
    lib: "downdraft_webui_cef",
    dir: "packages/engine/libraries/webui/native-cef",
    dest: "packages/engine/libraries/webui/native-cef/dist",
    flatCopy: true,
    noAndroid: true,
    // Linux and Windows have vendored CEF runtime layouts validated through
    // the release pipeline. darwin still needs its framework/helper app
    // bundle layout verified before it can join this list; without the
    // vendor dir the sys crate falls back to downloading + building CEF in
    // CI, which fails.
    targets: ["linux", "win32"],
    bins: ["downdraft_cef_helper"],
    // Chromium is opt-in because of its size: assemble a separate
    // downdraft-webui-cef-<plat> artifact instead of putting the runtime in
    // every consumer's core downdraft-native-<plat> download.
    bundle: "downdraft-webui-cef",
    // cef-dll-sys resolves the vendored runtime through CEF_PATH when the
    // dir exists (else it downloads the pinned archive to OUT_DIR itself).
    // Values are relative to the crate dir — the vendor tree is shared by
    // both webui backends under libraries/webui/vendor.
    runtimeEnv: { CEF_PATH: "../vendor/cef" },
    // Stage the merged Release+Resources tree next to the cdylib — the
    // $ORIGIN rpath resolves libcef.so there at dlopen. `glob` finds the
    // single versioned cef_<os>_<arch> dir under the vendor root; `exclude`
    // drops build-only entries (headers, cmake, wrapper sources).
    runtimeStage: {
      glob: "../vendor/cef/*/cef_*",
      // fetch-cef.mjs can cache several platforms below the same versioned
      // vendor root on a dev host. Pick the cef_<os>_<arch> tree matching
      // the target instead of whichever readdir returns first.
      platformDirs: {
        "linux-x64": "cef_linux_x86_64",
        "linux-arm64": "cef_linux_aarch64",
        "win32-x64": "cef_windows_x86_64",
        "win32-arm64": "cef_windows_aarch64",
      },
      exclude: [
        "include", "cmake", "libcef_dll", "CMakeLists.txt", "CREDITS.html", "archive.json", "Debug", "obj",
        // Windows build-time/sample payload — the runtime needs libcef.dll
        // plus resources, not the import library or bootstrap executables.
        "libcef.lib", "bootstrap.exe", "bootstrapc.exe",
      ],
    },
    // CEF's minimal linux distribution ships libcef.so with a full debug
    // section (~1.4 GiB). Strip only the staged copy; the vendored tree stays
    // untouched for local debugging.
    stripRuntime: ["libcef.so"],
  },
  {
    pkg: "downdraft-webui-wpe",
    lib: "downdraft_webui_wpe",
    dir: "packages/engine/libraries/webui/native-wpe",
    dest: "packages/engine/libraries/webui/native-wpe/dist",
    flatCopy: true,
    targets: ["linux", "android"],
    // The vendored Debian-trixie WPE prefix — lib/ lands at <dist>/lib/
    // (our rpath is $ORIGIN/lib), libexec/ + share/ travel alongside so a
    // dev launch can bind-mount them onto the hardcoded system paths
    // (/usr/lib/x86_64-linux-gnu/wpe-webkit-2.0, /usr/share/wpe-webkit-2.0)
    // inside a user namespace — see libraries/webui/README.md.
    runtimeStage: {
      glob: "../vendor/wpe-linux-x64",
      exclude: ["include", "manifest"],
    },
  },

  // Android only — the NativeActivity shell statically links downdraft-platform
  // and spawns embedded libnode; JS dlopens this .so so platform statics are
  // shared with the winit loop. Never a host target.
  {
    pkg: "downdraft-android-shell",
    lib: "downdraft_android",
    dir: "packages/android-shell",
    dest: "packages/android-shell/dist",
    flatCopy: false,
    androidOnly: true,
  },
];

/**
 * Resolve the runtime entries build-native.mjs stages beside a crate's
 * cdylib. Returns names plus source paths in the vendored runtime; bundle
 * assembly uses the names but copies from the staged dist dir so strip/
 * dereference transformations are preserved. Mirrors build-native's
 * one-versioned-dir behavior.
 */
export function resolveRuntimeStageEntries(root, crate, nodePlat) {
  if (!crate.runtimeStage) return [];
  const segs = crate.runtimeStage.glob.split("/");
  const excluded = new Set(crate.runtimeStage.exclude ?? []);
  let dirs = [join(root, crate.dir)];
  segs.forEach((seg) => {
    dirs = dirs.flatMap((d) => {
      if (!existsSync(d)) return [];
      if (seg.includes("*")) {
        const re = new RegExp(`^${seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
        return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && re.test(e.name)).map((e) => join(d, e.name));
      }
      const p = join(d, seg);
      return existsSync(p) ? [p] : [];
    });
  });
  const wantedDir = nodePlat ? crate.runtimeStage.platformDirs?.[nodePlat] : undefined;
  if (wantedDir) dirs = dirs.filter((d) => d.endsWith(wantedDir));
  const runtimeDir = dirs[0];
  if (!runtimeDir) return [];
  return readdirSync(runtimeDir, { withFileTypes: true })
    .filter((e) => !excluded.has(e.name))
    .map((e) => ({ name: e.name, src: join(runtimeDir, e.name) }));
}

// node (process.platform-process.arch) ↔ rust target triples.
export const NODE_TO_RUST = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "android-arm64": "aarch64-linux-android",
  "android-x64": "x86_64-linux-android",
};
export const RUST_TO_NODE = Object.fromEntries(Object.entries(NODE_TO_RUST).map(([k, v]) => [v, k]));

export function libFileName(libName, nodePlat) {
  if (nodePlat.startsWith("win32")) return `${libName}.dll`;
  if (nodePlat.startsWith("darwin")) return `lib${libName}.dylib`;
  return `lib${libName}.so`;
}
