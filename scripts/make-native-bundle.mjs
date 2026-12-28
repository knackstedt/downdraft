// ============================================================================
// make-native-bundle.mjs — assemble downdraft-native-<platform>-<arch>.tar.gz
// bundles from staged native artifacts (built by build-native.mjs). Crates
// may opt into a separate bundle through `bundle` in native-crates.mjs —
// heavy opt-in runtimes (Chromium/CEF) must not inflate the core download.
//
// Usage: node scripts/make-native-bundle.mjs [linux-x64 darwin-arm64 ...]
//        (defaults to the host platform)
//
// Core bundle layout:
//   downdraft-platform/libdowndraft_platform.so   (etc. per crate)
//   downdraft-physics/libdowndraft_physics.so
//   ...
//
// Separate bundles use the same crate-dir shape under their own tarball
// (downdraft-webui-cef-<platform>-<arch>.tar.gz). fetch-native.mjs unpacks
// core crate dirs back into each crate's staged location;
// stage-native-packages.mjs flattens both bundle families into their npm
// platform packages.
// ============================================================================

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CRATES, libFileName, resolveRuntimeStageEntries } from "./native-crates.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const nodePlats = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [`${process.platform}-${process.arch}`];

const artifactsDir = join(root, "artifacts");
mkdirSync(artifactsDir, { recursive: true });

function writeBundle(staging, tarball, count) {
  rmSync(tarball, { force: true });
  execFileSync("tar", ["-czf", tarball, "-C", staging, "."], { stdio: "inherit" });
  // Publish a sha256sum-compatible checksum beside the tarball — fetch-native.mjs
  // and publish.yml verify downloads against it.
  const sha = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  writeFileSync(`${tarball}.sha256`, `${sha}  ${basename(tarball)}\n`);
  rmSync(staging, { recursive: true, force: true });
  console.log(`[bundle] ${tarball} (${count} libs) sha256=${sha}`);
}

/**
 * Copy one crate's cdylib, companion binaries, and (for separate opt-in
 * bundles) staged runtime tree into a bundle staging dir. Returns false when
 * a declared runtime tree is unavailable — producing a webui package without
 * libcef.so would pass packaging while failing at first dlopen.
 */
function copyCratePayload(crate, nodePlat, destDir, includeRuntime) {
  const file = libFileName(crate.lib, nodePlat);
  const srcDir = join(root, crate.dest, nodePlat);
  const src = join(srcDir, file);
  if (!existsSync(src)) {
    console.warn(`[bundle] skipping missing artifact: ${src}`);
    return null;
  }

  mkdirSync(destDir, { recursive: true });
  copyFileSync(src, join(destDir, file));
  let complete = true;

  // Companion binaries (e.g. the CEF render-process helper) — build-native
  // stages them next to the lib; the bundle must carry them too.
  (crate.bins ?? []).forEach((bin) => {
    const binFile = nodePlat.startsWith("win32") ? `${bin}.exe` : bin;
    const binSrc = join(srcDir, binFile);
    if (!existsSync(binSrc)) {
      console.warn(`[bundle] missing bin artifact: ${binSrc}`);
      complete = false;
      return;
    }
    copyFileSync(binSrc, join(destDir, binFile));
  });

  if (!includeRuntime || !crate.runtimeStage) return complete;

  // Optional runtime trees staged next to the cdylib (CEF resources,
  // libcef.so, WPE libexec, ...). Copy the staged dist output rather than the
  // vendor source so transformations such as stripping libcef.so survive.
  const runtimeEntries = resolveRuntimeStageEntries(root, crate, nodePlat);
  if (!runtimeEntries.length) {
    console.warn(`[bundle] no vendored runtime entries for ${crate.pkg} — run the backend fetch script first`);
    return false;
  }
  runtimeEntries.forEach((runtimeEntry) => {
    const runtimeSrc = join(srcDir, runtimeEntry.name);
    if (!existsSync(runtimeSrc)) {
      console.warn(`[bundle] missing runtime entry: ${runtimeSrc}`);
      complete = false;
      return;
    }
    cpSync(runtimeSrc, join(destDir, runtimeEntry.name), { recursive: true, dereference: true });
  });
  return complete;
}

for (let _i = 0, _it = nodePlats, _n = _it.length; _i < _n; _i++) {
  const nodePlat = _it[_i];
  const groups = new Map();
  for (let _j = 0, _jt = CRATES, _m = _jt.length; _j < _m; _j++) {
    const crate = _jt[_j];
    const bundle = crate.bundle ?? "downdraft-native";
    if (!groups.has(bundle)) groups.set(bundle, []);
    groups.get(bundle).push(crate);
  }

  for (const [bundleName, crates] of groups.entries()) {
    const staging = join(artifactsDir, `bundle-${bundleName}-${nodePlat}`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });

    let count = 0;
    let complete = true;
    crates.forEach((crate) => {
      const includeRuntime = bundleName !== "downdraft-native";
      const copied = copyCratePayload(crate, nodePlat, join(staging, crate.pkg), includeRuntime);
      if (copied === true) count++;
      else if (copied === false) complete = false;
    });

    if (!count) {
      if (bundleName === "downdraft-native") {
        console.error(`[bundle] no artifacts staged for ${nodePlat} — run build-native.mjs first`);
        process.exit(1);
      }
      console.warn(`[bundle] no artifacts staged for ${bundleName}/${nodePlat}`);
      rmSync(staging, { recursive: true, force: true });
      continue;
    }
    if (!complete) {
      console.warn(`[bundle] ${bundleName}/${nodePlat} incomplete — not packing a partial runtime`);
      rmSync(staging, { recursive: true, force: true });
      continue;
    }

    writeBundle(staging, join(artifactsDir, `${bundleName}-${nodePlat}.tar.gz`), count);
  }
}
