// ============================================================================
// `draft plugin` — CLI subcommand for plugin management.
//
// Usage:
//   draft plugin new <name> --format <format> --app <app> [options]
//   draft plugin list [--app <app>]
// ============================================================================

import { createLogger } from "@downdraft/engine";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { basename, join } from "path";
import { print } from "./args";
import { findAppDirUpward, findMonorepoRoot } from "./paths";
import { scaffoldPlugin } from "./scaffold-plugin";

const log = createLogger();

export async function pluginCommand(args: string[]): Promise<void> {
  // `draft mod new ...` injects --mod flag so scaffoldPlugin generates mod.json.
  // `draft plugin new ...` defaults to plugin.json (legacy).
  let modMode = false;
  if (args[0] === "--mod") {
    modMode = true;
    args = args.slice(1);
  }
  const subcommand = args[0];
  const rest = args.slice(1);

  switch (subcommand) {
    case "new":
      await pluginNew(rest, modMode);
      break;
    case "list":
      pluginList(rest);
      break;
    case "help":
    case "--help":
    case "-h":
      printPluginHelp(modMode);
      break;
    default:
      log.error("plugin", `Unknown subcommand: "${subcommand ?? ""}"`);
      printPluginHelp(modMode);
      process.exit(1);
  }
}

async function pluginNew(args: string[], modMode: boolean): Promise<void> {
  // Simple arg parsing: draft plugin new <name> --format <format> --app <app> [--version <ver>] [--author <name>] [--description <desc>] [--target <dir>] [--force] [--mod] [--with <ext>]
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }

  const id = positional[0];
  if (!id) {
    log.error("plugin", `Usage: draft ${modMode ? "mod" : "plugin"} new <name> --format <format> --app <app>`);
    process.exit(1);
  }

  const format = (flags.format as string) ?? (modMode ? "asset" : "worker-js");
  const app = (flags.app as string) ?? "";
  if (!app) {
    log.error("plugin", "--app is required (e.g. --app my-app)");
    process.exit(1);
  }

  const validFormats = ["worker-js", "quickjs", "wasm", "asset"];
  if (!validFormats.includes(format)) {
    log.error("plugin", `Invalid format "${format}". Valid: ${validFormats.join(", ")}`);
    process.exit(1);
  }

  const name = (flags.name as string) ?? id.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const version = (flags.version as string) ?? "1.0.0";
  const author = flags.author as string | undefined;
  const description = flags.description as string | undefined;
  const targetDir = (flags.target as string) ?? ".";
  const force = flags.force === true;

  // Parse --with <ext> for mod extensions (repeatable).
  const withFlags: string[] = [];
  if (flags.with) {
    if (typeof flags.with === "string") withFlags.push(flags.with);
    // Also scan args for repeated --with
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--with" && i + 1 < args.length && !args[i + 1].startsWith("--")) {
        if (!withFlags.includes(args[i + 1])) withFlags.push(args[i + 1]);
      }
    }
  }
  const validExtensions = ["assets", "maps", "physics", "shader-postfx", "shader-material"];
  withFlags.forEach((ext) => {
    if (!validExtensions.includes(ext)) {
      log.error("plugin", `Invalid --with extension "${ext}". Valid: ${validExtensions.join(", ")}`);
      process.exit(1);
    }
  });

  await scaffoldPlugin({
    id,
    name,
    format: format as any,
    app,
    version,
    author,
    description,
    targetDir,
    force,
    mod: modMode,
    extensions: withFlags.length > 0 ? withFlags as any : undefined,
  });
}

function pluginList(args: string[]): void {
  // Find all dev/apps/*/plugins/*/{plugin.json,mod.json} (monorepo), or
  // <appDir>/plugins/* when running inside a standalone app repo.
  const monorepoRoot = findMonorepoRoot();
  const filterApp = args.find((a) => !a.startsWith("--"));

  let appDirs: { name: string; dir: string }[];
  if (monorepoRoot) {
    // dev/apps/ holds tracked in-repo development apps; games/ holds local clones.
    appDirs = ["dev/apps", "games"]
      .flatMap((base) => {
        const dir = join(monorepoRoot, base);
        return existsSync(dir)
          ? readdirSync(dir).filter((g) => statSync(join(dir, g)).isDirectory()).map((g) => ({ name: g, dir: join(dir, g) }))
          : [];
      });
    if (appDirs.length === 0) {
      log.info("plugin", "No dev/apps/ or games/ directories found.");
      return;
    }
  } else {
    const appDir = findAppDirUpward();
    if (!appDir) {
      log.info("plugin", "No dev/apps/ directory found and not inside an app repo.");
      return;
    }
    appDirs = [{ name: basename(appDir), dir: appDir }];
  }

  let found = 0;

  for (let _i = 0, _it = appDirs, _n = _it.length; _i < _n; _i++) { const { name: app, dir: appDirPath } = _it[_i];
    if (filterApp && app !== filterApp) continue;
    const pluginsDir = join(appDirPath, "plugins");
    if (!existsSync(pluginsDir)) continue;
    for (const plugin of readdirSync(pluginsDir)) {
      // Prefer mod.json, fall back to plugin.json.
      const modPath = join(pluginsDir, plugin, "mod.json");
      const pluginPath = join(pluginsDir, plugin, "plugin.json");
      const manifestPath = existsSync(modPath) ? modPath : existsSync(pluginPath) ? pluginPath : null;
      if (!manifestPath) continue;
      const isMod = manifestPath === modPath;
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
        const extCount = manifest.extensions
          ? Object.values(manifest.extensions).reduce(
              (n: number, v: any) => n + (Array.isArray(v) ? v.length : (v && typeof v === "object" ? Object.keys(v).length : 0)),
              0,
            )
          : 0;
        const extLabel = isMod && extCount > 0 ? ` (${extCount} ext)` : "";
        log.info("plugin", `  ${app}/${plugin} — ${manifest.name ?? plugin} v${manifest.version ?? "?"} [${manifest.format ?? "?"}/${manifest.tier ?? "?"}]${isMod ? " [mod]" : ""}${extLabel}`);
        found++;
      } catch {
        log.warn("plugin", `  ${app}/${plugin} — invalid ${isMod ? "mod.json" : "plugin.json"}`);
      }
    }
  }

  if (found === 0) {
    log.info("plugin", "No plugins or mods found.");
  } else {
    log.info("plugin", `Found ${found} plugin(s)/mod(s).`);
  }
}

function printPluginHelp(modMode: boolean): void {
  const cmd = modMode ? "mod" : "plugin";
  print(`
draft ${cmd} — manage user-authored ${modMode ? "mods" : "plugins"}

Usage:
  draft ${cmd} new <name> --format <format> --app <app> [options]
  draft ${cmd} list [--app <app>]

Commands:
  new     Scaffold a new ${modMode ? "mod" : "plugin"} directory
  list    List discovered ${modMode ? "mods + plugins" : "plugins + mods"} in dev/apps/*/plugins/*

Options for 'new':
  --format <format>     Plugin format: worker-js, quickjs, wasm, asset${modMode ? " (default: asset)" : " (default: worker-js)"}
  --app <app>         Target app appId (required, e.g. my-app)
  --name <name>         Display name (default: derived from id)
  --version <ver>       Plugin version (default: 1.0.0)
  --author <name>       Author name
  --description <desc>  Short description
  --target <dir>        Target directory (default: current dir)
  --force               Overwrite if directory exists${modMode ? `
  --with <ext>          Include extension bucket (repeatable): assets, maps, physics, shader-postfx, shader-material` : ""}
`);
}
