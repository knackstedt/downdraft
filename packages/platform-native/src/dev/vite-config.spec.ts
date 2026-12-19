import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAliases } from "./vite-config.mjs";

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
