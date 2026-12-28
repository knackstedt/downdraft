import { confinePath } from "@downdraft/engine";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { scaffold, type ScaffoldOptions } from "./scaffold";

const baseOpts: ScaffoldOptions = {
  template: "minimal",
  name: "test-app",
  description: "test",
  author: "test",
  version: "0.0.1",
  aiCompanion: false,
  force: true,
};

describe("scaffold target and template paths", () => {
  let origCwd: string;
  let tempRoot: string;

  beforeEach(() => {
    origCwd = process.cwd();
    tempRoot = mkdtempSync(join(tmpdir(), "scaffold-spec-"));
    process.chdir(tempRoot);
  });

  afterEach(() => {
    process.chdir(origCwd);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("accepts normal relative target paths", async () => {
    const target = "my-app";
    await scaffold(target, { ...baseOpts, force: true });
    // The scaffold should have created the target directory within the cwd.
    expect(existsSync(join(tempRoot, target))).toBe(true);
  });

  it("accepts parent directory traversal in the user-selected target path", async () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), "scaffold-outside-"));
    try {
      const target = relative(tempRoot, outsideRoot);
      expect(target.startsWith("..")).toBe(true);
      await scaffold(target, { ...baseOpts, force: true });
      expect(existsSync(join(outsideRoot, "package.json"))).toBe(true);
    } finally {
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  it("accepts absolute target paths outside the current working directory", async () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), "scaffold-outside-"));
    try {
      await scaffold(outsideRoot, { ...baseOpts, force: true });
      expect(existsSync(join(outsideRoot, "package.json"))).toBe(true);
    } finally {
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  it("rejects parent directory traversal in template name", async () => {
    await expect(
      scaffold("my-app", { ...baseOpts, template: "../../etc/passwd" }),
    ).rejects.toThrow("escapes base directory");
  });
});

describe("scaffold path traversal (confinePath direct)", () => {
  it("allows relative paths within base dir", () => {
    expect(() => confinePath(process.cwd(), "my-app")).not.toThrow();
  });

  it("rejects ../../etc/passwd", () => {
    expect(() => confinePath(process.cwd(), "../../etc/passwd")).toThrow("escapes base directory");
  });

  it("rejects absolute paths outside the project", () => {
    expect(() => confinePath(process.cwd(), "/etc/passwd")).toThrow("escapes base directory");
  });
});
