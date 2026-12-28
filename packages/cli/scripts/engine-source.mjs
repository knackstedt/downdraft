// engine-source.mjs — decides whether bundling resolves @downdraft/* via
// the "downdraft-source" export condition (TypeScript src/) or the default
// condition (pre-built dist/).
//
// Published packages ship dist/ so standalone consumers bundle fast-built
// ESM. In the engine monorepo (or any install where dist/ hasn't been
// generated) the default target doesn't exist — without this the packager
// fails with "Could not resolve: @downdraft/...". Mirrors `draft dev`'s
// rule: monorepo defaults to source, everything else defaults to dist,
// --engine-source / --engine-dist override.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export const SOURCE_CONDITION = "downdraft-source";

function enginePkgRoot(fromFile) {
  try {
    const req = createRequire(resolve(fromFile));
    return dirname(req.resolve("@downdraft/engine/package.json"));
  } catch {
    return null;
  }
}

/**
 * @param {string[]} argv raw flag list (process.argv.slice(2))
 * @param {string} fromFile file to anchor @downdraft/engine resolution at
 *   (typically the app entry — covers workspace links and standalone repos)
 * @returns {string[] | undefined} Bun.build `conditions` override
 */
export function engineConditions(argv, fromFile) {
  if (argv.includes("--engine-dist")) return undefined;
  if (argv.includes("--engine-source")) return [SOURCE_CONDITION];
  const pkg = enginePkgRoot(fromFile);
  // Workspace-linked engine → always source (a stale dist/ would silently
  // package old code). Detect the engine's own checkout rather than the
  // CLI script's location: in a standalone app the CLI lives under
  // node_modules while a bun-link'ed engine resolves to the real monorepo.
  // npm-installed engine packages sit under node_modules too and never have
  // the repo-level build script two directories up.
  const engineRepoRoot = pkg ? resolve(pkg, "../..") : null;
  const linkedMonorepo = !!(engineRepoRoot &&
    existsSync(join(engineRepoRoot, "scripts/build-native.mjs")) &&
    existsSync(join(engineRepoRoot, "packages/engine/package.json")));
  if (!pkg || linkedMonorepo || !existsSync(join(pkg, "dist"))) {
    return [SOURCE_CONDITION];
  }
  return undefined;
}
