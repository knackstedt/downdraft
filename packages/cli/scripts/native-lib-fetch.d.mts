export function platformLibCandidates(
  platKey: string,
  monorepoRoot: string,
  platPkgRoot: string | null,
  nativePkgRoot: string | null,
): string[];

export function resolveNpmLibDir(
  pkgName: string,
  cacheKey: string,
  candidates: string[],
  cacheRoot: string,
  version: string | null,
): Promise<string | null>;

export function resolvePlatLibDir(
  platKey: string,
  candidates: string[],
  cacheRoot: string,
  version: string | null,
): Promise<string | null>;
