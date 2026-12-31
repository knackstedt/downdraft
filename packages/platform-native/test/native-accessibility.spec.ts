// Optional native accessibility cdylib smoke tests. The adapter is present
// only when the artifact was built/fetched; AT-SPI activation itself is not
// required because inactive adapters still validate and drop updates.

import { describe, expect, it } from "bun:test";
import { createNativeAccessibilityAdapter } from "../src/accessibility/index";

const adapter = createNativeAccessibilityAdapter();

const MINIMAL_ROOT = JSON.stringify({
  nodes: [[0, { role: "window", actions: 0, childActions: 0, flags: 0, properties: { children: [] } }]],
  tree: { root: 0 },
  treeId: "00000000-0000-0000-0000-000000000000",
  focus: 0,
});

describe.skipIf(!adapter)("native accessibility adapter", () => {
  it("accepts valid TreeUpdate JSON and rejects malformed input", () => {
    expect(adapter?.updateJson(MINIMAL_ROOT)).toBe(true);
    expect(adapter?.updateJson("{not json")).toBe(false);
    expect(Array.isArray(adapter?.pollEvents())).toBe(true);
  });

  it("destroys cleanly", () => {
    expect(() => adapter?.destroy()).not.toThrow();
  });
});
