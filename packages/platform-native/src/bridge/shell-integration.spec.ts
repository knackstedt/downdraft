import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellIntegration } from "./shell-integration";

const savedPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = savedPath;
});

function mockGdbus(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(root, "gdbus.log");
  const path = join(bin, "gdbus");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`);
  chmodSync(path, 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
  return log;
}

describe("ShellIntegration Linux launcher fallback", () => {
  test("emits Unity count and progress signals", () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "dd-shell-integration-"));
    const log = mockGdbus(root);
    try {
      const shell = new ShellIntegration({ desktopAppId: "dev.example.app", windowHandle: 0 });
      expect(shell.setBadgeCount(3)).toBe(true);
      expect(shell.setTaskbarProgress(0.42)).toBe(true);
      expect(shell.setTaskbarProgress(null)).toBe(true);
      const lines = readFileSync(log, "utf-8");
      expect(lines).toContain("application://dev.example.app.desktop");
      expect(lines).toContain("'count': <int64 3>");
      expect(lines).toContain("'count-visible': <true>");
      expect(lines).toContain("'progress': <double 0.4200>");
      expect(lines).toContain("'progress-visible': <false>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
