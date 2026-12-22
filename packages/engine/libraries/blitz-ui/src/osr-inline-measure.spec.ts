// ============================================================================
// osr-inline-measure.spec.ts — regression for the vendored blitz-dom patch
// backporting upstream blitz#943.
//
// Flex/grid layout probes inline containers with ComputeSize at widths that
// are not their final layout widths. Those probes must not overwrite the
// persistent Parley layout: when the container's PerformLayout is later
// served from the Taffy cache, paint uses the retained line breaking and
// alignment. Before the patch, the boot resize sequence below left centered
// button text painted at its left padding edge until a hover restyle forced
// inline layout to run again.
//
// Requires the native-osr cdylib; skips when it hasn't been built.
// ============================================================================

import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { OsrDoc } from "./native-osr-ffi";

const LIB_CANDIDATES = [
  "../native-osr/dist/linux-x64/libdowndraft_blitz_osr.so",
  "../native-osr/dist/darwin-arm64/libdowndraft_blitz_osr.dylib",
  "../native-osr/dist/libdowndraft_blitz_osr.so",
  "../native-osr/target/release/libdowndraft_blitz_osr.so",
];
const haveLib =
  !!process.env.DOWNDRAFT_OSR_LIB ||
  LIB_CANDIDATES.some((p) => existsSync(resolve(import.meta.dir, p)));

const FINAL_W = 2516;
const FINAL_H = 1380;

const HTML = `<html><head><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; }
</style></head><body style="background:#000">
  <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center">
    <div style="display:flex;flex-direction:column;align-items:center;gap:10px">
      <div id="start" style="color:#ff0000;min-width:240px;text-align:center;border:1px solid #222222;padding:8px 18px;font-size:13px;background:#050505">START RUN</div>
    </div>
  </div>
</body></html>`;

function scanRedText(
  buf: Uint8Array,
  width: number,
  rect: { x: number; y: number; w: number; h: number },
) {
  let minX = Infinity;
  let maxX = -Infinity;
  let count = 0;
  const x0 = Math.max(0, Math.floor(rect.x + 2));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.w - 2));
  const y0 = Math.max(0, Math.floor(rect.y + 2));
  const y1 = Math.min(FINAL_H, Math.ceil(rect.y + rect.h - 2));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      if (buf[i] > 120 && buf[i + 1] < 100 && buf[i + 2] < 100) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        count++;
      }
    }
  }
  return count ? { minX, maxX, center: (minX + maxX) / 2, count } : null;
}

describe.skipIf(!haveLib)("osr inline measure invalidation", () => {
  it("keeps centered flex-item text centered across boot-time viewport resizes", () => {
    const doc = OsrDoc.create(1, 1, 1, HTML);
    if (!doc) throw new Error("OsrDoc.create failed");

    // The native shell can reconcile one or more surface sizes before the
    // first full-size frame. Layout at each size must leave the persistent
    // inline layout in its final-aligned state, not merely produce the right
    // outer box size.
    expect(doc.frame()).not.toBeNull();
    doc.resize(1280, 720, 1);
    expect(doc.frame()).not.toBeNull();
    doc.resize(FINAL_W, FINAL_H, 1);
    const buf = doc.frame();
    if (!buf) throw new Error("final frame returned null");

    const rect = doc.nodeRect(doc.query("#start"));
    if (!rect) throw new Error("#start rect unavailable");
    expect(rect.w).toBeCloseTo(240, 1);

    const text = scanRedText(buf, FINAL_W, rect);
    if (!text) throw new Error("no red text pixels found in #start");
    expect(text.count).toBeGreaterThan(20);
    expect(Math.abs(text.center - (rect.x + rect.w / 2))).toBeLessThanOrEqual(1.5);

    doc.destroy();
  });
});
