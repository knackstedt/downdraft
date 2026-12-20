import { createLogger } from "@downdraft/engine";
import { spawn } from "child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { basename, resolve } from "node:path";
import { parseArgs, print, renderHelp } from "./args";
import { findMonorepoRoot, resolveAppDir } from "./paths";
import { getCommand } from "./usage";

const log = createLogger();

type Renderer = "gpu" | "cpu";

/** Grab an OS-assigned free TCP port so e2e runs don't collide with a
 *  running dev instance on the old pinned port (9976). */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no port assigned"))));
    });
    srv.on("error", reject);
  });
}

interface TestArgs {
  app: string;
  mcpPort: number;
  spec: string | null;
  renderer: Renderer;
  deterministic: boolean;
  headed: boolean;
  verbose: boolean;
}

function parseTestArgs(args: string[]): TestArgs {
  const entry = getCommand("test")!;
  const parsed = parseArgs(args, entry.schema);
  if (parsed.help) {
    print(renderHelp(entry.usage, entry.schema));
    process.exit(0);
  }
  const port = parsed.flags.port as number;
  return {
    app: parsed.flags.app as string,
    mcpPort: port,
    spec: (parsed.flags.spec as string) || null,
    renderer: parsed.flags.renderer as Renderer,
    deterministic: !(parsed.flags["no-deterministic"] as boolean),
    headed: parsed.flags.headed as boolean,
    verbose: parsed.flags.verbose as boolean,
  };
}

/**
 * Check whether xvfb-run is available on the system.
 */
function hasXvfb(): boolean {
  try {
    return existsSync("/usr/bin/xvfb-run") || existsSync("/usr/local/bin/xvfb-run");
  } catch {
    return false;
  }
}



export async function runTest(args: string[]): Promise<void> {
  const opts = parseTestArgs(args);
  const monorepoRoot = findMonorepoRoot();
  const appDir = resolveAppDir(opts.app || undefined);

  if (!opts.app && appDir) {
    opts.app = basename(appDir);
  }
  if (!opts.app) {
    log.error("test", `No app specified and none could be inferred from "${process.cwd()}".`);
    log.error("test", `Run "draft test --app=<name>" or pass --spec=<path>.`);
    process.exit(1);
  }

  // Default spec: <monorepo>/tests/e2e/<app>-smoke.spec.ts, the external-app
  // quarantine at tests/e2e/external/, or the standalone app's own tests/e2e
  // dir. When none exists, require --spec.
  let specPath = opts.spec ? resolve(opts.spec) : null;
  if (!specPath) {
    const candidates = [
      monorepoRoot ? resolve(monorepoRoot, "tests", "e2e", `${opts.app}-smoke.spec.ts`) : null,
      monorepoRoot ? resolve(monorepoRoot, "tests", "e2e", "external", `${opts.app}-smoke.spec.ts`) : null,
      appDir ? resolve(appDir, "tests", "e2e", `${opts.app}-smoke.spec.ts`) : null,
    ].filter((p): p is string => !!p);
    specPath = candidates.find((p) => existsSync(p)) ?? candidates[0];
  }
  if (!specPath || !existsSync(specPath)) {
    log.error("test", `No test spec found for app "${opts.app}".`);
    log.error("test", `Looked in: tests/e2e/${opts.app}-smoke.spec.ts and tests/e2e/external/${opts.app}-smoke.spec.ts`);
    log.error("test", `Pass --spec=<path> to specify a spec file.`);
    process.exit(1);
  }

  if (!opts.mcpPort) {
    opts.mcpPort = await findFreePort();
  }

  log.info("test", `
  ╔══════════════════════════════════════════╗
  ║   DownDraft Engine — E2E Test Runner     ║
  ╚══════════════════════════════════════════╝
  `);

  log.info("test", `  App:          ${opts.app}`);
  log.info("test", `  Spec:          ${specPath}`);
  log.info("test", `  MCP port:      ${opts.mcpPort}`);
  log.info("test", `  Renderer:      ${opts.renderer === "cpu" ? "SwiftShader (software)" : "hardware GPU"}`);
  log.info("test", `  Deterministic: ${opts.deterministic}`);
  log.info("test", `  Headed:        ${opts.headed}`);
  if (opts.verbose) log.info("test", `  Verbose:       on`);
  log.info("test", "");

  const env: Record<string, string> = {
    ...process.env,
    MCP_PORT: String(opts.mcpPort),
    MCP_TIMEOUT_MS: "120000",
  };

  if (opts.renderer === "cpu") {
    env.DOWNDRAFT_GPU = "swiftshader";
  } else {
    env.DOWNDRAFT_GPU = "hardware";
  }
  if (opts.deterministic) {
    env.DOWNDRAFT_DETERMINISTIC = "1";
  }
  env.DOWNDRAFT_AUTOMATION = "1";
  if (opts.headed) {
    // Show the window instead of running headless.
    env.DOWNDRAFT_HEADED = "1";
  } else {
    env.DOWNDRAFT_HEADLESS = "1";
  }

  // If no display is available, wrap in xvfb-run (common in CI).
  const testArgs = [
    "test",
    ...(monorepoRoot ? ["--conditions=downdraft-source"] : []),
    specPath,
  ];
  let cmd = "bun";
  let cmdArgs = testArgs;
  const noDisplay = !env.DISPLAY;
  if (noDisplay && hasXvfb()) {
    log.info("test", "No DISPLAY detected — wrapping in xvfb-run");
    cmd = "xvfb-run";
    cmdArgs = ["-a", "--", "bun", ...testArgs];
  } else if (noDisplay) {
    log.warn("test", "No DISPLAY and xvfb-run not found — the native window may fail to start.");
    log.warn("test", "Install xvfb with: sudo apt install xvfb");
  }

  const child = spawn(cmd, cmdArgs, {
    cwd: monorepoRoot ?? appDir ?? process.cwd(),
    stdio: "inherit",
    env,
  });

  const shutdown = () => {
    try { child.kill("SIGINT"); } catch {}
    setTimeout(() => {
      try { process.kill(-child.pid!, "SIGKILL"); } catch {}
      process.exit(130);
    }, 2000);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Await the child process so `draft test` blocks until the spec (and the
  // spawned app) fully finishes + cleans up. Without this, the async
  // function resolves immediately after spawning while the app is still
  // booting, and the next sequential e2e run starts concurrently — colliding
  // on the MCP port.
  const exitCode = await new Promise<number>((resolve) => {
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", (err) => {
      log.error("test", `Failed to spawn test process: ${err.message}`);
      resolve(1);
    });
  });

  if (exitCode === 0) {
    log.info("test", "All tests passed.");
  } else {
    log.error("test", `Tests failed with exit code ${exitCode}.`);
  }
  process.exit(exitCode);
}
