// ============================================================================
// state.ts — demo-level observables for MCP/diagnostics.
// ============================================================================

/** Snapshot of the host's per-doc raster stats (globalThis.__ddUiStats). */
export function statsSnapshot(): Record<string, unknown> {
  const s = (globalThis as {
    __ddUiStats?: Record<string, { frames: number; resolveMs: number; paintMs: number; diffMs: number; bytes: number }>;
  }).__ddUiStats ?? {};
  return {
    docs: Object.entries(s).map(([id, e]) => ({
      id,
      frames: e.frames,
      resolveMs: +e.resolveMs.toFixed(2),
      paintMs: +e.paintMs.toFixed(2),
      diffMs: +e.diffMs.toFixed(2),
      bytes: e.bytes,
    })),
    backend: "html-ui preview shim (dui target pending — docs/adr/0004)",
  };
}
