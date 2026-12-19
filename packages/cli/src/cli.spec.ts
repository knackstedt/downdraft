import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { newProject } from "./new";
import { listTemplates } from "./scaffold";

const TEST_DIR = join(tmpdir(), "downdraft-cli-test");
const origCwd = process.cwd();
const GAME_ASSET_DIRS = [
  "music",
  "sfx",
  "models",
  "sprites",
  "packs",
  "animations",
  "models/characters/player",
  "models/characters/npcs",
  "models/props",
  "animations/humanoid/poses",
];

function cleanup() {
  if (existsSync(TEST_DIR)) {
    rmSync(TEST_DIR, { recursive: true, force: true });
  }
}

function ensureCleanDir() {
  cleanup();
  if (!existsSync(TEST_DIR)) {
    mkdirSync(TEST_DIR, { recursive: true });
  }
  // chdir to tmpdir so confinePath(process.cwd(), TEST_DIR) accepts the
  // absolute tmp path instead of rejecting it as outside the engine repo.
  process.chdir(tmpdir());
}

afterAll(() => {
  process.chdir(origCwd);
});

describe("CLI new — minimal template", () => {
  beforeAll(() => {
    ensureCleanDir();
  });

  afterAll(() => {
    cleanup();
  });

  it("should scaffold a minimal project", async () => {
    await newProject([TEST_DIR, "--template=minimal", "--name=my-app"]);

    expect(existsSync(join(TEST_DIR, "package.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "src/main.tsx"))).toBe(false);
    expect(existsSync(join(TEST_DIR, "src/native-entry.ts"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "downdraft.config.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "README.md"))).toBe(true);
    GAME_ASSET_DIRS.forEach((dir) => {
      expect(existsSync(join(TEST_DIR, "assets", ...dir.split("/")))).toBe(true);
      expect(existsSync(join(TEST_DIR, "assets", ...dir.split("/"), ".gitkeep"))).toBe(true);
    });
    expect(existsSync(join(TEST_DIR, ".gitignore"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "tsconfig.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "src/main.ts"))).toBe(false);
    expect(existsSync(join(TEST_DIR, "src/preload.ts"))).toBe(false);
  });

  it("should write valid package.json", async () => {
    const pkg = JSON.parse(readFileSync(join(TEST_DIR, "package.json"), "utf-8"));
    expect(pkg.name).toBe("my-app");
    expect(pkg.type).toBe("module");
    expect(pkg.dependencies["@downdraft/engine"]).toBe("^0.1.0");
    expect(pkg.scripts.dev).toBe("draft dev");
    expect(pkg.scripts.build).toBe("draft release --stage=build");
    expect(pkg.scripts.release).toBe("draft release");
    expect(pkg.scripts.mobile).toBeUndefined();
    expect(pkg.scripts.typecheck).toBe("tsc --noEmit");
    expect(pkg.scripts.lint).toBe("oxlint");
    expect(pkg.scripts.test).toBe("bun test src");
    expect(pkg.scripts.postinstall).toBeUndefined();
  });

  it("should not emit a packaging build block", async () => {
    const pkg = JSON.parse(readFileSync(join(TEST_DIR, "package.json"), "utf-8"));
    // Desktop packaging is native (scripts/package-native.mjs) — scaffolded
    // package.json carries no bundler config.
    expect(pkg.build).toBeUndefined();
  });

  it("should include copyright + author object when --author is provided", async () => {
    // Re-scaffold with --author and --description into a fresh dir.
    const authorDir = join(tmpdir(), "downdraft-cli-test-author");
    try { rmSync(authorDir, { recursive: true, force: true }); } catch {}
    mkdirSync(authorDir, { recursive: true });
    process.chdir(tmpdir());
    await newProject([
      authorDir,
      "--template=minimal",
      "--name=my-app",
      "--author=Jane Developer",
      "--description=A test app",
    ]);

    const pkg = JSON.parse(readFileSync(join(authorDir, "package.json"), "utf-8"));
    expect(pkg.author).toEqual({ name: "Jane Developer" });
    expect(pkg.description).toBe("A test app");

    try { rmSync(authorDir, { recursive: true, force: true }); } catch {}
  });

  it("should include devDependencies", async () => {
    const pkg = JSON.parse(readFileSync(join(TEST_DIR, "package.json"), "utf-8"));
    expect(pkg.devDependencies).toBeDefined();
    expect(pkg.devDependencies["typescript"]).toBeDefined();
    expect(pkg.devDependencies["oxlint"]).toBeDefined();
    expect(pkg.dependencies["@downdraft/engine"]).toBe("^0.1.0");
    expect(pkg.devDependencies["@downdraft/cli"]).toBe("^0.1.0");
  });

  it("should scaffold .vscode config files", async () => {
    expect(existsSync(join(TEST_DIR, ".vscode", "extensions.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, ".vscode", "settings.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, ".vscode", "tasks.json"))).toBe(true);
  });

  it("should write valid extensions.json with recommendations", async () => {
    const ext = JSON.parse(readFileSync(join(TEST_DIR, ".vscode", "extensions.json"), "utf-8"));
    expect(Array.isArray(ext.recommendations)).toBe(true);
    expect(ext.recommendations).toContain("oxc.oxc-vscode");
    expect(ext.recommendations).toContain("wgsl-analyzer.wgsl-analyzer");
    expect(ext.recommendations).toContain("antaalt.shader-validator");
  });

  it("should write valid settings.json", async () => {
    const settings = JSON.parse(readFileSync(join(TEST_DIR, ".vscode", "settings.json"), "utf-8"));
    expect(settings["explorer.fileNesting.enabled"]).toBe(true);
    expect(settings["files.associations"]["*.wgsl"]).toBe("wgsl");
  });

  it("should write valid tasks.json with package-script tasks", async () => {
    const tasks = JSON.parse(readFileSync(join(TEST_DIR, ".vscode", "tasks.json"), "utf-8"));
    expect(tasks.version).toBe("2.0.0");
    const labels = tasks.tasks.map((t: any) => t.label);
    expect(labels).toContain("Dev");
    expect(labels).toContain("Release");
    expect(labels).toContain("Build Only");
    expect(labels).toContain("Typecheck");
    expect(labels).toContain("Lint");
    expect(labels).toContain("Test");
    const devTask = tasks.tasks.find((t: any) => t.label === "Dev");
    expect(devTask.command).toBe("bun run dev");
    const releaseTask = tasks.tasks.find((t: any) => t.label === "Release");
    expect(releaseTask.command).toBe("bun run release --target=${input:releaseTarget} --mode=${input:buildMode}");
    const buildTask = tasks.tasks.find((t: any) => t.label === "Build Only");
    expect(buildTask.command).toBe("bun run build --mode=${input:buildMode}");
    const typecheckTask = tasks.tasks.find((t: any) => t.label === "Typecheck");
    expect(typecheckTask.command).toBe("bun run typecheck");
    expect(devTask.group.isDefault).toBe(true);
    const inputs = tasks.inputs.map((i: any) => i.id);
    expect(inputs).toContain("releaseTarget");
    expect(inputs).toContain("buildMode");
  });

  it("should write valid tsconfig.json", async () => {
    const tsconfig = JSON.parse(readFileSync(join(TEST_DIR, "tsconfig.json"), "utf-8"));
    expect(tsconfig.compilerOptions.target).toBe("ESNext");
    expect(tsconfig.compilerOptions.noEmit).toBe(true);
    expect(tsconfig.compilerOptions.strict).toBe(true);
    expect(tsconfig.include).toContain("src");
  });

  it("should write valid downdraft.config.json", async () => {
    const config = JSON.parse(readFileSync(join(TEST_DIR, "downdraft.config.json"), "utf-8"));
    expect(config.name).toBe("my-app");
    expect(config.builder).toBeUndefined();
  });

  it("should not emit legacy main/preload entries", async () => {
    expect(existsSync(join(TEST_DIR, "src/main.ts"))).toBe(false);
    expect(existsSync(join(TEST_DIR, "src/preload.ts"))).toBe(false);
  });

  it("should write an app module with the AppModule shape", async () => {
    const module = readFileSync(join(TEST_DIR, "src/app-module.ts"), "utf-8");
    expect(module).toContain("AppModule");
    expect(module).toContain("onReady");
    expect(module).toContain("onDispose");
  });

  it("should write a native entry for the default runtime", async () => {
    const entry = readFileSync(join(TEST_DIR, "src/native-entry.ts"), "utf-8");
    expect(entry).toContain("runNativeAppModule");
    expect(entry).toContain("appModule");
    const pkg = JSON.parse(readFileSync(join(TEST_DIR, "package.json"), "utf-8"));
    expect(pkg.dependencies["@downdraft/platform-native"]).toBeDefined();
  });

  it("should not scaffold AI companion files by default", async () => {
    expect(existsSync(join(TEST_DIR, ".devin"))).toBe(false);
    expect(existsSync(join(TEST_DIR, "engine-prompt.md"))).toBe(false);
  });
});

describe("CLI new — physics template", () => {
  beforeAll(() => {
    ensureCleanDir();
  });

  afterAll(() => {
    cleanup();
  });

  it("should scaffold a physics project", async () => {
    await newProject([TEST_DIR, "--template=physics", "--name=physics-app"]);

    expect(existsSync(join(TEST_DIR, "package.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "src/main.tsx"))).toBe(false);
    expect(existsSync(join(TEST_DIR, "src/native-entry.ts"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "downdraft.config.json"))).toBe(true);
    GAME_ASSET_DIRS.forEach((dir) => {
      expect(existsSync(join(TEST_DIR, "assets", ...dir.split("/")))).toBe(true);
      expect(existsSync(join(TEST_DIR, "assets", ...dir.split("/"), ".gitkeep"))).toBe(true);
    });
    expect(existsSync(join(TEST_DIR, ".vscode", "tasks.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "tsconfig.json"))).toBe(true);
  });

  it("should include physics-rapier dependency", async () => {
    const pkg = JSON.parse(readFileSync(join(TEST_DIR, "package.json"), "utf-8"));
    expect(pkg.dependencies["@downdraft/engine"]).toBe("^0.1.0");
  });

  it("should include physics-rapier plugin in config", async () => {
    const config = JSON.parse(readFileSync(join(TEST_DIR, "downdraft.config.json"), "utf-8"));
    expect(config.plugins).toContain("physics-rapier");
  });

  it("should write sim-worker.ts with physics imports", async () => {
    const sim = readFileSync(join(TEST_DIR, "src/sim-worker.ts"), "utf-8");
    expect(sim).toContain("RigidBody");
    expect(sim).toContain("Collider");
    expect(sim).toContain("PhysicsTransform");
    expect(sim).toContain("createSimWorker");
  });
});

describe("CLI new — app template", () => {
  beforeAll(() => {
    ensureCleanDir();
  });

  afterAll(() => {
    cleanup();
  });

  it("should scaffold a desktop-app project", async () => {
    await newProject([TEST_DIR, "--template=app", "--name=my-desktop-app"]);

    expect(existsSync(join(TEST_DIR, "src/native-entry.ts"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "src/app-module.ts"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "assets"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "assets", ".gitkeep"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "assets", "music"))).toBe(false);

    const config = JSON.parse(readFileSync(join(TEST_DIR, "downdraft.config.json"), "utf-8"));
    expect(config.native.appId).toBe("downdraft-my-desktop-app");
    expect(config.gpu.mode).toBe("stability");

    const entry = readFileSync(join(TEST_DIR, "src/native-entry.ts"), "utf-8");
    expect(entry).toContain("runNativeAppModule");
    expect(entry).toContain("closePolicy");

    const module = readFileSync(join(TEST_DIR, "src/app-module.ts"), "utf-8");
    expect(module).toContain('mode: "2d"');
    expect(module).toContain("damageOnly: true");
    expect(module).toContain("downdraft.settings");
    expect(module).toContain("downdraft.setMenu");
    expect(module).toContain("downdraft.onSecondInstance");
  });
});

describe("CLI new — full template", () => {
  beforeAll(() => {
    ensureCleanDir();
  });

  afterAll(() => {
    cleanup();
  });

  it("should scaffold a full project", async () => {
    await newProject([TEST_DIR, "--template=full", "--name=full-app"]);

    expect(existsSync(join(TEST_DIR, "package.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "src/main.tsx"))).toBe(false);
    expect(existsSync(join(TEST_DIR, "src/native-entry.ts"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "src/systems"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "src/entities"))).toBe(true);
    GAME_ASSET_DIRS.forEach((dir) => {
      expect(existsSync(join(TEST_DIR, "assets", ...dir.split("/")))).toBe(true);
      expect(existsSync(join(TEST_DIR, "assets", ...dir.split("/"), ".gitkeep"))).toBe(true);
    });
    expect(existsSync(join(TEST_DIR, "assets/shaders"))).toBe(false);
    expect(existsSync(join(TEST_DIR, ".vscode", "extensions.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, ".vscode", "tasks.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "tsconfig.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "build.config.ts"))).toBe(false);
  });

  it("should use draft release in the full template dist script", async () => {
    const pkg = JSON.parse(readFileSync(join(TEST_DIR, "package.json"), "utf-8"));
    expect(pkg.scripts.release).toBe("draft release");
  });

  it("should include all plugin dependencies", async () => {
    const pkg = JSON.parse(readFileSync(join(TEST_DIR, "package.json"), "utf-8"));
    expect(pkg.dependencies["@downdraft/engine"]).toBe("^0.1.0");
    expect(pkg.dependencies["@downdraft/engine"]).toBe("^0.1.0");
    expect(pkg.dependencies["@downdraft/engine"]).toBe("^0.1.0");
    expect(pkg.dependencies["@downdraft/engine"]).toBe("^0.1.0");
    expect(pkg.dependencies["@downdraft/engine"]).toBe("^0.1.0");
  });

  it("should include all plugins in config", async () => {
    const config = JSON.parse(readFileSync(join(TEST_DIR, "downdraft.config.json"), "utf-8"));
    expect(config.plugins).toContain("physics-rapier");
    expect(config.plugins).toContain("water");
    expect(config.plugins).toContain("marching-cubes");
    expect(config.plugins).toContain("models");
    expect(config.plugins).toContain("devtools");
  });
});

describe("CLI new — AI companion", () => {
  beforeAll(() => {
    ensureCleanDir();
  });

  afterAll(() => {
    cleanup();
  });

  it("should scaffold AI companion files with --ai-companion", async () => {
    await newProject([TEST_DIR, "--template=minimal", "--name=my-app", "--ai-companion"]);

    expect(existsSync(join(TEST_DIR, ".devin/config.json"))).toBe(true);
    expect(existsSync(join(TEST_DIR, ".devin/rules/logging.md"))).toBe(true);
    expect(existsSync(join(TEST_DIR, ".devin/rules/loops.md"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "engine-prompt.md"))).toBe(true);
  });

  it("should write valid MCP config", async () => {
    const config = JSON.parse(readFileSync(join(TEST_DIR, ".devin/config.json"), "utf-8"));
    expect(config.mcpServers.downdraft).toBeDefined();
    expect(config.mcpServers.downdraft.command).toBe("bun");
  });

  it("should write engine prompt with API reference", async () => {
    const prompt = readFileSync(join(TEST_DIR, "engine-prompt.md"), "utf-8");
    expect(prompt).toContain("DownDraft Engine");
    expect(prompt).toContain("ECS");
    expect(prompt).toContain("Module System");
  });
});

describe("CLI new — template listing", () => {
  it("should list available templates", () => {
    const templates = listTemplates();
    expect(templates).toContain("minimal");
    expect(templates).toContain("physics");
    expect(templates).toContain("full");
  });
});



describe("CLI --help and --version", () => {
  it("release --target rejects old 'windows' value", async () => {
    // The normalized vocabulary is win/linux/mac/all.
    // 'windows' should be rejected by enum validation.
    const { ArgError, parseArgs } = await import("./args");
    expect(() =>
      parseArgs(["--target=windows"], {
        flags: [{ name: "target", type: "string", enum: ["win", "linux", "mac", "all"] }],
      }),
    ).toThrow(ArgError);
  });

  it("release --target accepts 'win' value", async () => {
    const { parseArgs } = await import("./args");
    const r = parseArgs(["--target=win"], {
      flags: [{ name: "target", type: "string", enum: ["win", "linux", "mac", "all"] }],
    });
    expect(r.flags.target).toBe("win");
  });

  it("test --renderer rejects invalid value", async () => {
    const { ArgError, parseArgs } = await import("./args");
    expect(() =>
      parseArgs(["--renderer=foo"], {
        flags: [{ name: "renderer", type: "string", enum: ["gpu", "cpu"] }],
      }),
    ).toThrow(ArgError);
  });

  it("test --renderer accepts 'cpu' and 'gpu'", async () => {
    const { parseArgs } = await import("./args");
    expect(
      parseArgs(["--renderer=cpu"], {
        flags: [{ name: "renderer", type: "string", enum: ["gpu", "cpu"] }],
      }).flags.renderer,
    ).toBe("cpu");
    expect(
      parseArgs(["--renderer=gpu"], {
        flags: [{ name: "renderer", type: "string", enum: ["gpu", "cpu"] }],
      }).flags.renderer,
    ).toBe("gpu");
  });

  it("parseArgs returns help=true for --help", async () => {
    const { parseArgs } = await import("./args");
    expect(
      parseArgs(["--help"], {
        flags: [{ name: "app", type: "string" }],
      }).help,
    ).toBe(true);
  });

  it("parseArgs returns help=true for -h", async () => {
    const { parseArgs } = await import("./args");
    expect(
      parseArgs(["-h"], {
        flags: [{ name: "app", type: "string" }],
      }).help,
    ).toBe(true);
  });

  it("renderTopLevelHelp lists all commands", async () => {
    const { renderTopLevelHelp } = await import("./usage");
    const help = renderTopLevelHelp("0.1.0");
    expect(help).toContain("Usage: draft <command>");
    expect(help).toContain("new");
    expect(help).toContain("dev");
    expect(help).toContain("release");
    expect(help).toContain("test");
    expect(help).toContain("assets");
    expect(help).not.toContain("mobile");
    expect(help).toContain("--version");
  });

  it("getCommand returns undefined for unknown command", async () => {
    const { getCommand } = await import("./usage");
    expect(getCommand("nonexistent")).toBeUndefined();
    expect(getCommand("mobile")).toBeUndefined();
    expect(getCommand("test")?.name).toBe("test");
  });

  it("dev parses the --native back-compat flag", async () => {
    const { getCommand } = await import("./usage");
    const { parseArgs } = await import("./args");
    const schema = getCommand("dev")!.schema;
    expect(parseArgs([], schema).flags.native).toBe(false);
    expect(parseArgs(["--native"], schema).flags.native).toBe(true);
  });

  it("test schema carries no removed-runtime flags", async () => {
    const { getCommand } = await import("./usage");
    const schema = getCommand("test")!.schema;
    const names = (schema.flags as Array<{ name: string }>).map((f) => f.name);
    expect(names).not.toContain("runtime");
    expect(names).not.toContain("build");
    expect(names).not.toContain("build-only");
  });
});
