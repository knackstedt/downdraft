// ============================================================================
// stage-native-packages.mjs — populate the npm platform packages
// (@downdraft/native-<platform>-<arch>) from core artifact bundles, and
// opt-in runtime packages (@downdraft/native-webui-cef-<platform>-<arch>)
// from their separate browser-runtime bundles.
//
// Usage: node scripts/stage-native-packages.mjs <dir-of-tarballs>
//
// Unpacks each bundle into packages/<pkg>/lib/ — crate payloads are
// flattened into one lib/ dir, matching the resolver's search path. Runtime
// directories (locales/, libexec/, ...) remain directories because native
// loaders resolve them relative to the cdylib. Called by publish.yml before
// scripts/publish-packages.mjs.
// ============================================================================

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const srcDir = process.argv[2];
if (!srcDir || !existsSync(srcDir)) {
  console.error("usage: node scripts/stage-native-packages.mjs <dir containing downdraft-*.tar.gz>");
  process.exit(1);
}

function specForPackageDir(dirName) {
  const rest = dirName.slice("native-".length);
  if (rest.startsWith("webui-cef-")) {
    const plat = rest.slice("webui-cef-".length);
    return {
      dirName,
      plat,
      tarball: `downdraft-webui-cef-${plat}.tar.gz`,
      kind: "webui-cef",
    };
  }
  return {
    dirName,
    plat: rest,
    tarball: `downdraft-native-${rest}.tar.gz`,
    kind: "core",
  };
}

// Every packages/native-*/ dir must get a bundle — a partial release must
// fail here rather than silently ship a platform package with no lib/.
// (native-mobile-android-* are populated by node-mobile bundles instead.)
const specs = readdirSync(join(root, "packages"))
  .filter((d) => /^native-/.test(d) && !/^native-mobile-/.test(d) && existsSync(join(root, "packages", d, "package.json")))
  .map(specForPackageDir);
const missing = specs.filter((s) => !existsSync(join(srcDir, s.tarball)));
if (missing.length) {
  console.error(`[stage] missing bundles for: ${missing.map((s) => `${s.dirName} ← ${s.tarball}`).join(", ")}`);
  process.exit(1);
}

for (let _i = 0, _it = specs, _n = _it.length; _i < _n; _i++) {
  const spec = _it[_i];
  const pkgDir = join(root, "packages", spec.dirName);

  const extractDir = join(pkgDir, ".staging");
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  execFileSync("tar", ["-xzf", join(srcDir, spec.tarball), "-C", extractDir], { stdio: "inherit" });

  const libDir = join(pkgDir, "lib");
  rmSync(libDir, { recursive: true, force: true });
  mkdirSync(libDir, { recursive: true });

  let count = 0;
  // Bundle layout: <crate-pkg>/<artifact-or-runtime-entry>. Flatten each
  // crate's top-level payload into lib/. Versioned runtime libraries such as
  // libvulkan.so.1 intentionally do not match a simple "*.so" filter.
  readdirSync(extractDir, { withFileTypes: true }).forEach((crateEnt) => {
    if (!crateEnt.isDirectory()) return;
    const crateDir = join(extractDir, crateEnt.name);
    readdirSync(crateDir, { withFileTypes: true }).forEach((entry) => {
      cpSync(join(crateDir, entry.name), join(libDir, entry.name), { recursive: true, dereference: true });
      count++;
    });
  });
  rmSync(extractDir, { recursive: true, force: true });

  if (spec.plat.startsWith("win32")) {
    const crtNeedles = ["VCRUNTIME140", "MSVCP140"];
    const dynamicCrt = readdirSync(libDir)
      .filter((f) => /^downdraft.*\.(dll|exe)$/i.test(f))
      .filter((f) => {
        const upper = readFileSync(join(libDir, f)).toString("latin1").toUpperCase();
        return crtNeedles.some((needle) => upper.includes(needle));
      });
    if (dynamicCrt.length) {
      console.error(`[stage] ${spec.tarball} links the dynamic MSVC runtime: ${dynamicCrt.join(", ")}`);
      process.exit(1);
    }
  }

  if (spec.kind === "webui-cef") {
    const required = spec.plat.startsWith("win32")
      ? [
        "downdraft_webui_cef.dll", "downdraft_cef_helper.exe", "libcef.dll", "chrome_elf.dll",
        "icudtl.dat", "resources.pak", "v8_context_snapshot.bin", "locales",
        "LICENSE.txt", "CREDITS.html",
        "vulkan-1.dll", "vk_swiftshader.dll", "vk_swiftshader_icd.json",
      ]
      : [
        "libdowndraft_webui_cef.so", "downdraft_cef_helper", "libcef.so", "chrome-sandbox",
        "icudtl.dat", "resources.pak", "v8_context_snapshot.bin", "locales",
        "LICENSE.txt", "CREDITS.html",
        "libvulkan.so.1", "libvk_swiftshader.so", "vk_swiftshader_icd.json",
      ];
    const absent = required.filter((f) => !existsSync(join(libDir, f)));
    if (absent.length) {
      console.error(`[stage] ${spec.tarball} is missing CEF runtime payload: ${absent.join(", ")}`);
      process.exit(1);
    }
  }
  console.log(`[stage] ${spec.tarball} → packages/${spec.dirName}/lib/ (${count} entries)`);
}
