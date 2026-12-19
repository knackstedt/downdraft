import { describe, expect, it } from "bun:test";
import { sanitizeWindowState } from "./host-lifecycle";
import type { NativeWindow } from "./window/native-window";

function windowWithMonitors(monitors: { x: number; y: number; width: number; height: number }[]): NativeWindow {
  return { getMonitorBounds: () => monitors } as unknown as NativeWindow;
}

describe("window-state geometry sanitization", () => {
  const monitors = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: -2560, y: 0, width: 2560, height: 1440 },
  ];

  it("accepts a normal on-screen geometry", () => {
    const result = sanitizeWindowState(
      { x: 100, y: 100, width: 800, height: 600 },
      windowWithMonitors(monitors),
    );
    expect(result?.state).toMatchObject({ x: 100, y: 100, width: 800, height: 600 });
    expect(result?.restorePosition).toBe(true);
  });

  it("keeps the size but drops a fully offscreen position", () => {
    const result = sanitizeWindowState(
      { x: 10_000, y: 10_000, width: 800, height: 600 },
      windowWithMonitors(monitors),
    );
    expect(result?.state.width).toBe(800);
    expect(result?.state.height).toBe(600);
    expect(result?.restorePosition).toBe(false);
  });

  it("accepts positions on a negative-coordinate monitor", () => {
    const result = sanitizeWindowState(
      { x: -2000, y: 200, width: 800, height: 600 },
      windowWithMonitors(monitors),
    );
    expect(result?.restorePosition).toBe(true);
  });

  it("clamps sizes to the largest currently attached monitor", () => {
    const result = sanitizeWindowState(
      { x: 100, y: 100, width: 8000, height: 4000 },
      windowWithMonitors(monitors),
    );
    expect(result?.state.width).toBe(2560);
    expect(result?.state.height).toBe(1440);
  });

  it("rejects degenerate output-teardown sizes", () => {
    [[0, 0], [1, 1], [7, 400], [400, 7]].forEach(([width, height]) => {
      expect(sanitizeWindowState(
        { x: 100, y: 100, width: width!, height: height! },
        windowWithMonitors(monitors),
      )).toBeNull();
    });
  });

  it("persists legitimately small utility-window sizes", () => {
    const result = sanitizeWindowState(
      { x: 100, y: 100, width: 32, height: 24 },
      windowWithMonitors(monitors),
    );
    expect(result?.state).toMatchObject({ width: 32, height: 24 });
    expect(result?.restorePosition).toBe(true);
  });

  it("keeps legacy positions when monitor introspection is unavailable", () => {
    const result = sanitizeWindowState(
      { x: -40, y: -20, width: 800, height: 600 },
      windowWithMonitors([]),
    );
    expect(result?.restorePosition).toBe(true);
  });
});
