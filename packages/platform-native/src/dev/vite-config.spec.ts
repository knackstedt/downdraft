import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAliases, isInitialScanSymlinkCreate, nativeHmrPlugin } from "./vite-config.mjs";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("buildAliases", () => {
  test("loads wildcard tsconfig paths without treating /* as a block comment", () => {
    const dir = mkdtempSync(join(tmpdir(), "dd-vite-config-"));
    mkdirSync(join(dir, "src/shared"), { recursive: true });
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        paths: {
          "@app/shared": ["./src/shared"],
          "@app/shared/*": ["./src/shared"],
        },
      },
    }));
    const aliases = buildAliases(dir, null) as Array<{ find: RegExp; replacement: string }>;
    expect(aliases.some((a) => a.find.test("@app/shared"))).toBe(true);
    expect(aliases.some((a) => a.find.test("@app/shared/trails"))).toBe(true);
    const wild = aliases.find((a) => a.find.test("@app/shared/trails"));
    expect(wild?.replacement).toBe(join(dir, "src/shared/$1"));
  });
});

describe("isInitialScanSymlinkCreate", () => {
  const stats = (ctimeMs: number, symlink: boolean) => ({
    ctimeMs,
    isSymbolicLink: () => symlink,
  });

  test("matches only symlink creates that predate the scan", () => {
    expect(isInitialScanSymlinkCreate("create", stats(99, true), 100)).toBe(true);
    expect(isInitialScanSymlinkCreate("create", stats(101, true), 100)).toBe(false);
    expect(isInitialScanSymlinkCreate("update", stats(99, true), 100)).toBe(false);
    expect(isInitialScanSymlinkCreate("create", stats(99, false), 100)).toBe(false);
    expect(isInitialScanSymlinkCreate("create", undefined, 100)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("nativeHmrPlugin symlink create filtering", () => {
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "dd-hmr-symlink-"));
    const nativeDir = join(dir, "packages/platform-native/native/linux-x64");
    mkdirSync(nativeDir, { recursive: true });
    const target = join(nativeDir, "target.so");
    const link = join(nativeDir, "libcef.so");
    writeFileSync(target, "x");
    return { dir, link, target };
  }

  function pluginFor(dir: string, events: string[]) {
    const plugin = nativeHmrPlugin({
      hostRestartPaths: ["packages/platform-native/native/"],
      appDir: dir,
      repoRoot: null,
      onEvent: (type: string) => events.push(type),
    });
    plugin.configureServer({ watcher: { add() {} } });
    return plugin;
  }

  function hotUpdate(plugin: ReturnType<typeof nativeHmrPlugin>, file: string) {
    return plugin.hotUpdate.handler.call(
      { environment: { name: "native" } },
      { type: "create", file, timestamp: Date.now(), modules: [] },
    );
  }

  test("swallows scan-noise creates for pre-existing symlinks", async () => {
    const { dir, link, target } = fixture();
    symlinkSync(target, link);
    await sleep(20);

    const events: string[] = [];
    const plugin = pluginFor(dir, events);
    expect(hotUpdate(plugin, link)).toEqual([]);

    expect(events).toEqual([]);
  });

  test("still classifies post-scan symlink creation", async () => {
    const { dir, link, target } = fixture();
    const events: string[] = [];
    const plugin = pluginFor(dir, events);
    await sleep(20);
    symlinkSync(target, link);

    expect(hotUpdate(plugin, link)).toEqual([]);
    await sleep(300);

    expect(events).toEqual(["host-restart"]);
  });

  test("coalesces a native-artifact copy burst into one host restart", async () => {
    const { dir } = fixture();
    const events: string[] = [];
    const plugin = pluginFor(dir, events);
    const nativeDir = join(dir, "packages/platform-native/native/linux-x64");

    const names = ["libdowndraft_platform.so", "libdowndraft_blitz_osr.so", "libdowndraft_controller.so"];
    for (let i = 0; i < names.length; i++) {
      expect(hotUpdate(plugin, join(nativeDir, names[i]!))).toEqual([]);
      await sleep(40);
    }
    await sleep(300);

    expect(events).toEqual(["host-restart"]);
  });
});
