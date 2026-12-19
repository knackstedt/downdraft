export function buildAliases(
  appDir: string,
  repoRoot: string | null,
): Array<{ find: RegExp; replacement: string }>;
