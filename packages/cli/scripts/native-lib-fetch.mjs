// ============================================================================
// native-lib-fetch.mjs — fetch @downdraft/native-<plat>-<arch> lib dirs
//
// The per-platform binary packages are published to npm as optional deps of
// @downdraft/platform-native, but npm/bun/deno skip installing packages whose
// os/cpu don't match the host — so cross-packaging (--target=win from linux,
// etc.) has no local copy of the target's cdylibs. The tarballs are still on
// the registry though; this fetches and caches them under
// <cacheRoot>/downdraft-native/<plat>-<arch>/lib.
// ============================================================================

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Return a lib/ dir from an npm binary artifact package — the first existing
 * candidate, else the package tarball fetched into the cache. Returns null
 * when nothing is available.
 *
 * @param {string} pkgName exact npm package name
 * @param {string} cacheKey filesystem-safe cache key (usually the platform)
 * @param {string[]} candidates existing dirs to try before fetching
 * @param {string} cacheRoot parent dir for the fetch cache
 * @param {string|null} version preferred package version (lockstep) — falls
 *   back to the registry's latest tag
 */
export async function resolveNpmLibDir(pkgName, cacheKey, candidates, cacheRoot, version) {
  const hit = candidates.find((d) => d && existsSync(d));
  if (hit) return hit;

  const cacheDir = join(cacheRoot, "downdraft-native", cacheKey, "lib");
  const marker = join(cacheRoot, "downdraft-native", cacheKey, ".version");
  // Cache hit is only valid if it holds the lockstep version — a versionless
  // cache would silently ship stale cdylibs after an engine bump. No marker
  // (pre-versioning cache) → refetch.
  if (existsSync(cacheDir) && readdirSync(cacheDir).length > 0) {
    const cached = existsSync(marker) ? readFileSync(marker, "utf8").trim() : null;
    if (!version || cached === version) return cacheDir;
  }

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const metaUrl = `https://registry.npmjs.org/${pkgName.replace("/", "%2F")}`;
    let meta = null;
    let ver = null;
    let tarball = null;
    let tarballVisible = false;
    // npm's replica/metadata endpoints can lag trusted publishing by several
    // minutes, especially for the multi-hundred-MB CEF artifact packages: the
    // packument often appears first while the exact /-/ tarball still 404s.
    // Poll both endpoints long enough to cover that replication window; a
    // premature miss otherwise strips an optional runtime from packaged apps.
    for (let attempt = 0; attempt < 24 && !tarballVisible; attempt++) {
      try {
        const res = await fetch(metaUrl);
        if (!res.ok) throw new Error(`metadata fetch failed (${res.status})`);
        meta = await res.json();
        ver = meta?.versions?.[version] ? version : meta?.["dist-tags"]?.latest;
        tarball = ver && meta.versions[ver]?.dist?.tarball;
        if (tarball) {
          try { tarballVisible = (await fetch(tarball, { method: "HEAD" })).ok; }
          catch { tarballVisible = false; }
        }
      } catch { /* retry through the full replication window below */ }
      if (!tarballVisible && attempt < 23) await delay(Math.min(20_000, 1000 * (2 ** attempt)));
    }
    if (!tarball) {
      console.warn(`[package] ${pkgName} metadata exposed no downloadable tarball`);
      return null;
    }
    if (!tarballVisible) {
      console.warn(`[package] ${pkgName} tarball did not become visible during the npm replication window`);
      return null;
    }

    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const tmp = mkdtempSync(join(tmpdir(), "dd-native-"));
      try {
        const tgz = join(tmp, "pkg.tgz");
        const res = await fetch(tarball);
        if (!res.ok) throw new Error(`tarball fetch failed (${res.status})`);
        writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
        execFileSync("tar", ["-xzf", tgz, "-C", tmp], { stdio: "pipe" });
        const libDir = join(tmp, "package", "lib");
        if (!existsSync(libDir) || readdirSync(libDir).length === 0) {
          throw new Error("tarball contains no populated package/lib directory");
        }
        rmSync(dirname(cacheDir), { recursive: true, force: true });
        mkdirSync(dirname(cacheDir), { recursive: true });
        // cpSync not renameSync: TMPDIR may be a different filesystem.
        cpSync(libDir, cacheDir, { recursive: true });
        writeFileSync(marker, ver);
        console.log(`[package] fetched ${pkgName}@${ver} from npm → ${cacheDir}`);
        return cacheDir;
      } catch (e) {
        lastError = e;
        if (attempt < 2) {
          console.warn(`[package] ${pkgName} download/extract failed, retrying: ${e?.message ?? e}`);
          await delay(750 * (attempt + 1));
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    throw lastError;
  } catch (e) {
    console.warn(`[package] ${pkgName} fetch failed: ${e?.message ?? e}`);
    return null;
  }
}


/**
 * Platform cdylib candidate dirs in packaging probe order. The per-target
 * npm artifact package carries the full engine cdylib set; platform-native's
 * postinstall dir carries only the platform sidecars and must not shadow it.
 *
 * @param {string} platKey e.g. "linux-x64"
 * @param {string} monorepoRoot engine monorepo root (or the closest equivalent
 *   in an installed CLI tree)
 * @param {string|null} platPkgRoot resolved @downdraft/platform-native root
 * @param {string|null} nativePkgRoot resolved @downdraft/native-<plat> root
 */
export function platformLibCandidates(platKey, monorepoRoot, platPkgRoot, nativePkgRoot) {
  return [...new Set([
    join(monorepoRoot, "packages/platform-native/native", platKey),
    nativePkgRoot && join(nativePkgRoot, "lib"),
    platPkgRoot && join(platPkgRoot, "native", platKey),
    platPkgRoot && join(platPkgRoot, platKey),
  ].filter(Boolean))];
}

/**
 * Return a dir containing the target platform's cdylibs — the first existing
 * candidate, else the @downdraft/native-<platKey> npm tarball fetched into
 * the cache. Returns null when nothing is available.
 *
 * @param {string} platKey e.g. "win32-x64", "darwin-arm64"
 * @param {string[]} candidates existing dirs to try before fetching
 * @param {string} cacheRoot parent dir for the fetch cache
 * @param {string|null} version preferred package version (platform-native's,
 *   lockstep) — falls back to the registry's latest tag
 */
export async function resolvePlatLibDir(platKey, candidates, cacheRoot, version) {
  return resolveNpmLibDir(`@downdraft/native-${platKey}`, platKey, candidates, cacheRoot, version);
}
