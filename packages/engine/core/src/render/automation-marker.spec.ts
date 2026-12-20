import { describe, expect, it } from "bun:test";
import { bakeMarkerTextMask, isAutomationHarness } from "./automation-marker";
import { GLYPH_H, GLYPH_W } from "../debug-draw/ascii-font";

describe("isAutomationHarness", () => {
  const KEYS = ["DOWNDRAFT_AUTOMATION", "DOWNDRAFT_HEADLESS", "DOWNDRAFT_HEADED"] as const;
  function withEnv<T>(fn: () => T): T {
    const saved = KEYS.map((k) => process.env[k]);
    KEYS.forEach((k) => delete process.env[k]);
    try {
      return fn();
    } finally {
      KEYS.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    }
  }

  it("is false outside the harness", () => {
    withEnv(() => expect(isAutomationHarness()).toBe(false));
  });

  it("is true for each harness signal", () => {
    withEnv(() => {
      for (const key of KEYS) {
        KEYS.forEach((k) => delete process.env[k]);
        process.env[key] = "1";
        expect(isAutomationHarness()).toBe(true);
      }
    });
  });

  it("ignores values other than \"1\"", () => {
    withEnv(() => {
      process.env.DOWNDRAFT_HEADLESS = "true";
      expect(isAutomationHarness()).toBe(false);
    });
  });

  it("lets DOWNDRAFT_AUTOMATION=0 opt out of the other signals", () => {
    withEnv(() => {
      process.env.DOWNDRAFT_AUTOMATION = "0";
      process.env.DOWNDRAFT_HEADLESS = "1";
      process.env.DOWNDRAFT_HEADED = "1";
      expect(isAutomationHarness()).toBe(false);
    });
  });
});

describe("bakeMarkerTextMask", () => {
  it("produces a mask sized to the text at the given scale", () => {
    const { data, width, height } = bakeMarkerTextMask("AUTO", 2);
    expect(width).toBe(4 * GLYPH_W * 2);
    expect(height).toBe(GLYPH_H * 2);
    expect(data.length).toBe(width * height);
  });

  it("lights pixels for glyph strokes and leaves gaps dark", () => {
    const { data, width, height } = bakeMarkerTextMask("A", 1);
    expect(width).toBe(GLYPH_W);
    expect(height).toBe(GLYPH_H);
    const lit = data.filter((px) => px === 255).length;
    // The "A" glyph has a non-trivial stroke but is mostly empty.
    expect(lit).toBeGreaterThan(8);
    expect(lit).toBeLessThan(width * height / 2);
    // Top row of "A" is '..XXX...' — the center pixels are lit.
    expect(data[0 * width + 2]).toBe(255);
    expect(data[0 * width + 3]).toBe(255);
    expect(data[0 * width + 0]).toBe(0);
  });

  it("scales glyphs by duplicating pixels", () => {
    const { data, width } = bakeMarkerTextMask("A", 2);
    // Row 0 of "A" is '..XXX...' — scaled ×2, pixel rows 0-1 both lit at x 4-7.
    expect(data[0 * width + 4]).toBe(255);
    expect(data[1 * width + 4]).toBe(255);
    expect(data[0 * width + 2]).toBe(0);
  });
});
