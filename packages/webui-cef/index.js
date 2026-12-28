// Public marker/helper package for the opt-in CEF runtime. The heavy
// binaries live in platform-specific optionalDependencies so unsupported
// operating systems and CPU architectures do not download them.

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export function cefPlatformPackageName(platform = process.platform, arch = process.arch) {
  return `@downdraft/native-webui-cef-${platform}-${arch}`;
}

/** Resolve a file inside the active platform runtime package, when installed. */
export function resolveCefRuntimeFile(file, platform = process.platform, arch = process.arch) {
  try {
    const req = createRequire(import.meta.url);
    const pkgJson = req.resolve(`${cefPlatformPackageName(platform, arch)}/package.json`);
    const p = join(dirname(pkgJson), "lib", file);
    return existsSync(p) ? p : null;
  } catch {
    return null;
  }
}
