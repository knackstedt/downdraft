// ============================================================================
// usage.ts — per-command usage strings + schema registry
// ============================================================================
//
// Single source of truth for every `draft` subcommand's synopsis, flags, and
// positionals. `index.ts` generates the top-level help from this registry;
// each command module imports its schema + usage string for `--help` output.
//

import type { CommandSchema } from "./args";

export interface CommandEntry {
  /** Command name as typed on the CLI (e.g. `"new"`). */
  name: string;
  /** One-line synopsis shown after `Usage:`. */
  usage: string;
  /** Short description for the top-level command list. */
  summary: string;
  /** Argument schema (flags + positionals). */
  schema: CommandSchema;
}

// ---------------------------------------------------------------------------
// Desktop target vocabulary (normalized): win | linux | mac | all
// Mobile target vocabulary: android | ios | all
// ---------------------------------------------------------------------------

const RELEASE_TARGETS = ["win", "linux", "mac", "android", "all"] as const;
const RELEASE_STAGES = ["build", "package", "release"] as const;
const RENDERER_TARGETS = ["gpu", "cpu"] as const;
const BUILD_MODES = ["dev", "debug", "prod"] as const;

// ---------------------------------------------------------------------------
// Command registry
// ---------------------------------------------------------------------------

export const COMMANDS: CommandEntry[] = [
  {
    name: "release",
    usage: "draft release [options]",
    summary: "Native build + package pipeline — compiles the app to a standalone binary via scripts/package-native.mjs",
    schema: {
      flags: [
        { name: "app", alias: "g", type: "string", description: "App to release (dev/apps/<app> in the engine repo). For multiple apps, use --apps. If omitted, infers from the current directory, or defaults to the only app in dev/apps/." },
        { name: "apps", type: "string", description: "Comma-separated app names (e.g. app-a,app-b)" },
        { name: "target", alias: "t", type: "string", default: "all", enum: [...RELEASE_TARGETS], description: "Target platform(s): win, linux, mac, android, or all (android can't mix with desktop targets)" },
        { name: "format", type: "string", description: "Package format(s), comma-separated: dir, deb, appimage, flatpak, rpm (linux only; default: build.linux.target in package.json, else dir)" },
        { name: "runtime", type: "string", enum: ["bun", "node", "deno", "all"], description: "JS runtime embedded in the package: bun (compiled binary), node, deno, or all (default: build.runtime in package.json, \"runtime\" in downdraft.config.json, else bun). node/deno are linux-only today" },
        { name: "stage", type: "string", default: "release", enum: [...RELEASE_STAGES], description: "Stage: build, package, or release (all compile the native binary)" },
        { name: "mode", type: "string", default: "prod", enum: [...BUILD_MODES], description: "Build mode" },
        { name: "abi", type: "string", default: "arm64-v8a", description: "Android ABI(s): arm64-v8a, x86_64, or all (android target only)" },
        { name: "min-sdk", type: "string", description: "Android minimum SDK (default 30; android target only)" },
        { name: "icon", type: "string", description: "App icon image (Android launcher icon; default: build.icon, assets/icon.png, or the embedded default)" },
        { name: "keystore", type: "string", description: "Android signing keystore path (or DOWNDRAFT_ANDROID_KEYSTORE; default: ~/.android/debug.keystore)" },
        { name: "keystore-pass", type: "string", description: "Android keystore password (prefer DOWNDRAFT_ANDROID_KEYSTORE_PASS to keep it out of the command line)" },
        { name: "keystore-alias", type: "string", description: "Android signing key alias (or DOWNDRAFT_ANDROID_KEYSTORE_ALIAS; default androiddebugkey)" },
        { name: "key-pass", type: "string", description: "Android signing key password when different from the keystore password (prefer DOWNDRAFT_ANDROID_KEY_PASS)" },
        { name: "node-flavor", type: "string", description: "Embedded Node build flavor: full (default) or lite — lite drops intl/inspector/sqlite/amaro (android target only)" },
        { name: "libs", type: "string", description: "Force-include optional engine cdylibs, comma-separated (android target only)" },
        { name: "exclude-libs", type: "string", description: "Exclude optional engine cdylibs, comma-separated (android target only)" },
        { name: "no-strip", type: "boolean", description: "Keep debug info/symtab in packaged .so's for native debugging (android target only)" },
        { name: "out", type: "string", default: "release", description: "Artifact output directory" },
        { name: "skip-build", type: "boolean", description: "Alias for --stage=package" },
        { name: "build-only", type: "boolean", description: "Alias for --stage=build" },
        { name: "mcp", type: "boolean", description: "Retain the MCP automation endpoint in the packaged binary" },
        { name: "bytecode", type: "boolean", description: "Embed pre-compiled bytecode in the bun-compiled binary — this is now the default; the flag is a no-op kept for compatibility (bun runtime only)" },
        { name: "no-bytecode", type: "boolean", description: "Opt out of bytecode embedding — smaller binary, slower cold start (bun runtime only)" },
        { name: "webui", type: "string", enum: ["cef", "wpe", "none", "auto"], description: "Heavyweight web UI backend to stage: cef (Chromium — desktop default), wpe (embedded WebKit — linux/android), none, or auto (default: webui.backend in downdraft.config.json, else auto)" },
        { name: "verbose", alias: "v", type: "boolean", description: "Verbose logging" },
      ],
    },
  },
  {
    name: "new",
    usage: "draft new [path] [options]",
    summary: "Scaffold a new app project",
    schema: {
      positionals: [{ name: "path", description: "Target directory (default: current dir)" }],
      flags: [
        { name: "template", type: "string", default: "minimal", description: "Project template (minimal | physics | full | appmodule | app)" },
        { name: "name", type: "string", description: "Project name (defaults to directory basename)" },
        { name: "description", type: "string", description: "Project description" },
        { name: "author", type: "string", description: "Author name (written as { name } in package.json)" },
        { name: "version", type: "string", default: "0.1.0", description: "Initial version" },
        { name: "ai-companion", type: "boolean", description: "Scaffold .devin/ config + engine-prompt.md" },
        { name: "force", type: "boolean", description: "Scaffold into a non-empty directory" },
        { name: "list-templates", type: "boolean", description: "List available templates and exit" },
      ],
    },
  },
  {
    name: "dev",
    usage: "draft dev [options] [-- app-args...]",
    summary: "Start the app on the native runtime (winit + wgpu; Bun, Node, or Deno host — see --runtime). Run from an app directory (cwd inference).",
    schema: {
      positionals: [{ name: "app-args", variadic: true, description: "Arguments forwarded to the app (e.g. model/file paths) — visible to it as process.argv.slice(2)" }],
      flags: [
        { name: "entry", type: "string", description: "App entrypoint file (defaults to src/native-entry.ts)" },
        { name: "port", type: "number", description: "MCP HTTP port (default: auto-assign)" },
        { name: "runtime", type: "string", enum: ["bun", "node", "deno"], description: "JS runtime hosting the dev shell (default: DD_RUNTIME env, \"runtime\" in downdraft.config.json, else bun → node → deno auto-detect)" },
        { name: "watch", type: "boolean", description: "Back-compat no-op — the HMR dev shell always watches" },
        { name: "no-hmr", type: "boolean", description: "Disable HMR — spawn the entry directly (bun run), no dev shell" },
        { name: "engine-source", type: "boolean", description: "Resolve @downdraft/engine|platform-native from linked TypeScript source (default in the monorepo; enables file-level engine HMR)" },
        { name: "engine-dist", type: "boolean", description: "Resolve engine packages from their pre-built dist/ tree (default outside the monorepo; externalized = near-zero transform cost, no engine-file HMR)" },
        { name: "native", type: "boolean", description: "Back-compat alias — native is the default runtime" },
        { name: "native-debug", type: "boolean", description: "Load debug native libraries (built via build-native.mjs --debug) — sets DD_NATIVE_PROFILE=debug for the spawned runtime" },
        { name: "webui", type: "string", enum: ["cef", "wpe", "none", "auto"], description: "Heavyweight web UI backend: cef (Chromium — desktop default), wpe (embedded WebKit — linux dev/android), none, or auto (default: DD_WEBUI_BACKEND, webui.backend in downdraft.config.json, else auto)" },
        { name: "devtools-agent", type: "boolean", description: "Inject the devtools agent into the dev shell — CDP inspector + network/console/heap feed for a devtools viewer (DD_DEVTOOLS_AGENT=<path> overrides the bundled agent)" },
        { name: "verbose", alias: "v", type: "boolean", description: "Verbose logging" },
      ],
    },
  },
  {
    name: "devtools",
    usage: "draft devtools [options]",
    summary: "Launch the standalone devtools viewer — attaches to running/flaky targets over CDP/feed (works from any directory)",
    schema: {
      flags: [
        { name: "runtime", type: "string", enum: ["bun", "node", "deno"], description: "JS runtime hosting the viewer (default: DD_RUNTIME env, else bun → node → deno auto-detect)" },
        { name: "no-hmr", type: "boolean", description: "Disable HMR — spawn the viewer entry directly (bun run), no dev shell" },
        { name: "engine-source", type: "boolean", description: "Resolve @downdraft/engine|platform-native from linked TypeScript source (default in the monorepo)" },
        { name: "engine-dist", type: "boolean", description: "Resolve engine packages from their pre-built dist/ tree (default outside the monorepo)" },
        { name: "native-debug", type: "boolean", description: "Load debug native libraries — sets DD_NATIVE_PROFILE=debug for the spawned runtime" },
        { name: "verbose", alias: "v", type: "boolean", description: "Verbose logging" },
      ],
    },
  },
  {
    name: "debug",
    usage: "draft debug [path] [options]",
    summary: "Debug-mode diagnostic shell (currently does not launch the app)",
    schema: {
      positionals: [{ name: "path", description: "Project path (default: current dir)" }],
      flags: [
        { name: "verbose", alias: "v", type: "boolean", description: "Verbose logging" },
        { name: "no-devtools", type: "boolean", description: "Disable the devtools overlay (sets DOWNDRAFT_DISABLE_DEVTOOLS=1)" },
        { name: "inspector", type: "boolean", description: "Enable the Node inspector (chrome://inspect)" },
      ],
    },
  },
  {
    name: "assets",
    usage: "draft assets <command> [project] [options]",
    summary: "Manage remote asset packs (pull, push, list, init, add, add-store)",
    schema: {
      positionals: [
        { name: "command", required: true, description: "init | add-store | add | pull | push | list" },
        { name: "project", description: "Project path (default: current dir)" },
      ],
      flags: [
        { name: "verbose", alias: "v", type: "boolean", description: "Verbose logging" },
      ],
    },
  },
  {
    name: "mcp",
    usage: "draft mcp <action> [args] [options]",
    summary: "Call MCP automation tools on a running app (instances | tools | call | screenshot | stdio | run)",
    schema: {
      positionals: [
        { name: "action", required: true, description: "instances | tools | call | screenshot | stdio | run" },
        { name: "args", variadic: true, description: "Action args: <tool> [json] | <file.png> | <script> [script-args]" },
      ],
      flags: [
        { name: "app-id", type: "string", description: "Select instance by appId" },
        { name: "pid", type: "number", description: "Select instance by PID" },
        { name: "url", type: "string", description: "Explicit MCP HTTP URL (skips PID-file discovery)" },
        { name: "token", type: "string", description: "Bearer token (auto-read from <pid>.token otherwise)" },
        { name: "editor", type: "boolean", description: "Target the instance's editor endpoint (<pid>.editor — createMcpModule transport:\"http\") instead of the automation endpoint" },
        { name: "json", type: "boolean", description: "Print the raw result envelope (image data elided to {bytes} unless --out)" },
        { name: "out", type: "string", description: "Write image/binary result blocks to file(s)" },
        { name: "max-bytes", type: "number", description: "Cap printed output in bytes (default 262144)" },
        { name: "schema", type: "string", description: "tools action: print one tool's inputSchema JSON" },
        { name: "app", alias: "g", type: "string", description: "run action: app name (dev/apps/<name>)" },
        { name: "entry", type: "string", description: "run action: explicit native entry file" },
        { name: "headed", type: "boolean", description: "run action: show the app window" },
        { name: "gpu", type: "string", enum: ["auto", "hardware", "swiftshader"], description: "run action: WebGPU backend (default: auto)" },
        { name: "deterministic", type: "boolean", description: "run action: DOWNDRAFT_DETERMINISTIC=1 (fixed seed, paused render loop)" },
        { name: "port", alias: "p", type: "number", description: "run action: pin the MCP port (default: auto)" },
        { name: "timeout", type: "number", description: "Per-request timeout ms; readiness budget for run" },
        { name: "verbose", alias: "v", type: "boolean", description: "Verbose logging" },
      ],
    },
  },
  {
    name: "plugin",
    usage: "draft plugin <new|list> [args] [options]",
    summary: "Manage user-authored plugins (scaffold plugin.json manifests or list discovered plugins/mods)",
    schema: {
      positionals: [
        { name: "command", required: true, description: "new | list" },
        { name: "args", variadic: true, description: "new: <name>; list: optional app filter" },
      ],
      flags: [
        { name: "format", type: "string", enum: ["worker-js", "quickjs", "wasm", "asset"], description: "Plugin format for new (default: worker-js)" },
        { name: "app", type: "string", description: "Target app appId (required for new)" },
        { name: "name", type: "string", description: "Display name (default: derived from id)" },
        { name: "version", type: "string", default: "1.0.0", description: "Plugin version" },
        { name: "author", type: "string", description: "Author name" },
        { name: "description", type: "string", description: "Short description" },
        { name: "target", type: "string", description: "Target directory (default: current dir)" },
        { name: "force", type: "boolean", description: "Overwrite if the target directory exists" },
      ],
    },
  },
  {
    name: "mod",
    usage: "draft mod <new|list> [args] [options]",
    summary: "Manage user-authored mods (alias for draft plugin; scaffolds mod.json manifests)",
    schema: {
      positionals: [
        { name: "command", required: true, description: "new | list" },
        { name: "args", variadic: true, description: "new: <name>; list: optional app filter" },
      ],
      flags: [
        { name: "format", type: "string", enum: ["worker-js", "quickjs", "wasm", "asset"], description: "Plugin format for new (default: asset)" },
        { name: "app", type: "string", description: "Target app appId (required for new)" },
        { name: "name", type: "string", description: "Display name (default: derived from id)" },
        { name: "version", type: "string", default: "1.0.0", description: "Plugin version" },
        { name: "author", type: "string", description: "Author name" },
        { name: "description", type: "string", description: "Short description" },
        { name: "target", type: "string", description: "Target directory (default: current dir)" },
        { name: "force", type: "boolean", description: "Overwrite if the target directory exists" },
        { name: "with", type: "string", enum: ["assets", "maps", "physics", "shader-postfx", "shader-material"], description: "Include extension bucket (repeatable)" },
      ],
    },
  },
  {
    name: "test",
    usage: "draft test [options]",
    summary: "Run e2e tests via bun:test (SwiftShader + deterministic by default; default specs use the in-app MCP RPC harness)",
    schema: {
      flags: [
        { name: "app", alias: "g", type: "string", required: true, description: "App to test (dev/apps/<app>)" },
        { name: "spec", alias: "s", type: "string", description: "Spec file to run (default: tests/e2e/<app>-smoke.spec.ts)" },
        { name: "port", alias: "p", type: "number", default: 0, description: "MCP port (0 = auto-assign a free port)" },
        { name: "renderer", alias: "r", type: "string", default: "cpu", enum: [...RENDERER_TARGETS], description: "WebGPU backend: cpu=SwiftShader, gpu=hardware" },
        { name: "no-deterministic", type: "boolean", description: "Disable fixed seed / render loop pause" },
        { name: "headed", type: "boolean", description: "Show the window instead of running headless" },
        { name: "verbose", alias: "v", type: "boolean", description: "Verbose logging" },
      ],
    },
  },
];

/** Look up a command entry by name. */
export function getCommand(name: string): CommandEntry | undefined {
  return COMMANDS.find((c) => c.name === name);
}

/** Render the top-level `draft` help string from the registry. */
export function renderTopLevelHelp(version: string): string {
  const lines: string[] = [];
  lines.push(`DownDraft Engine CLI v${version}`);
  lines.push("");
  lines.push("Usage: draft <command> [options]");
  lines.push("");
  lines.push("Commands:");
  const maxName = Math.max(...COMMANDS.map((c) => c.name.length));
  COMMANDS.forEach((c) => {
    lines.push(`  ${c.name.padEnd(maxName + 2)} ${c.summary}`);
  });
  lines.push("");
  lines.push("Global options:");
  lines.push("  -h, --help     Show help for a command (draft <cmd> --help)");
  lines.push("  -V, --version  Print the CLI version and exit");
  lines.push("");
  lines.push("Run `draft help <command>` for command-specific details.");
  return lines.join("\n");
}
