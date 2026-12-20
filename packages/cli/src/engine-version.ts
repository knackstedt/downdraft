import { readFileSync } from "fs";

/**
 * Dependency range scaffolded apps should use for the lockstepped
 * `@downdraft/*` packages. The CLI package version is the release version,
 * so using it here keeps `draft new` aligned with the CLI that generated the
 * project instead of pinning newly scaffolded apps to an ancient 0.1.x line.
 */
export function downdraftDependencyRange(): string {
  const packageJsons = ["../package.json", "../../../package.json"];
  for (let i = 0; i < packageJsons.length; i++) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(packageJsons[i], import.meta.url), "utf8"));
      if (typeof pkg.version === "string" && pkg.version.length > 0) {
        return `^${pkg.version}`;
      }
    } catch {
      // Try the next layout below.
    }
  }
  // The CLI always ships package.json; this fallback only keeps unusual local
  // development harnesses usable. A dist-tag is preferable to a stale pin.
  return "latest";
}
