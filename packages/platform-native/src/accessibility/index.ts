// ============================================================================
// accessibility — bindings for the platform AccessKit adapters.
//
// Linux uses the optional `downdraft_accessibility` cdylib (accesskit_unix →
// AT-SPI) so zbus never becomes a load-time dependency of the core platform
// library. Windows UIA and macOS NSAccessibility are different: their adapters
// must subclass the window before first show, so those lightweight backends
// are compiled into `downdraft_platform` and expose the same dd_accessibility_*
// ABI from that library. JS owns tree composition and action semantics in all
// cases; platform callbacks cross as drained JSON events rather than direct
// FFI callbacks.
//
// The backend is optional by design. A missing artifact, stale ABI, or an
// unsupported platform produces null; html-ui then behaves exactly as before
// except that it does not expose a DOM accessibility tree.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { join } from "node:path";
import { assertNativeAbi, assertPlatformAbi, EXPECTED_ACCESSIBILITY_ABI, formatNativeLibraryError } from "../ffi/abi";
import { dlopen, ptr, readMappedRange } from "../ffi/ffi-adapter";
import type { ptr as Ptr } from "../ffi/ffi-adapter";
import { packageRoot, resolveNativeLibrary, resolvePlatformLibrary } from "../ffi/lib-paths";

const log = createLogger("info");

export interface NativeAccessibilityAdapter {
  readonly backend: "atspi" | "uia" | "nsaccessibility";
  /** Apply a serialized accesskit::TreeUpdate. False means invalid input or
   *  an internal adapter fault; callers may retry on the next composition. */
  updateJson(json: string): boolean;
  /** Drain queued events (activation/deactivation/action requests). */
  pollEvents(): unknown[];
  setWindowFocus(focused: boolean): void;
  setWindowBounds(
    outer: { x0: number; y0: number; x1: number; y1: number },
    inner: { x0: number; y0: number; x1: number; y1: number },
  ): void;
  destroy(): void;
}

interface AccessibilitySymbols {
  dd_accessibility_create(): Ptr;
  dd_accessibility_backend_available(): number;
  dd_accessibility_update(handle: Ptr, json: Ptr, len: number): number;
  dd_accessibility_poll_events(handle: Ptr): Ptr;
  dd_accessibility_events_len(handle: Ptr): number;
  dd_accessibility_set_window_focus(handle: Ptr, focused: number): void;
  dd_accessibility_set_window_bounds(
    handle: Ptr,
    outerX0: number, outerY0: number, outerX1: number, outerY1: number,
    innerX0: number, innerY0: number, innerX1: number, innerY1: number,
  ): void;
  dd_accessibility_destroy(handle: Ptr): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Create one platform accessibility adapter. A process normally has one root
 * window and therefore one adapter; this is intentionally not a singleton so
 * tests/dev harnesses can isolate failures.
 */
export function createNativeAccessibilityAdapter(): NativeAccessibilityAdapter | null {
  const linux = process.platform === "linux";
  const embedded = process.platform === "win32" || process.platform === "darwin";
  if (!linux && !embedded) return null;

  const path = linux
    ? resolveNativeLibrary("downdraft_accessibility", {
        optional: true,
        crateDir: join(packageRoot, "native-accessibility"),
        envVars: ["DD_ACCESSIBILITY_LIB"],
        buildHint: 'run "cargo build -p downdraft-accessibility" from the repo root',
      })
    : resolvePlatformLibrary(true);
  if (!path) return null;

  const libName = linux ? "downdraft_accessibility" : "downdraft_platform";
  let lib: { symbols: AccessibilitySymbols };
  try {
    if (linux) assertNativeAbi(path, libName, EXPECTED_ACCESSIBILITY_ABI);
    else assertPlatformAbi(path);
    lib = dlopen(path, {
      dd_accessibility_create: { args: [], returns: "ptr" },
      dd_accessibility_backend_available: { args: [], returns: "i32" },
      dd_accessibility_update: { args: ["ptr", "ptr", "usize"], returns: "i32" },
      dd_accessibility_poll_events: { args: ["ptr"], returns: "ptr" },
      dd_accessibility_events_len: { args: ["ptr"], returns: "usize" },
      dd_accessibility_set_window_focus: { args: ["ptr", "i32"], returns: "void" },
      dd_accessibility_set_window_bounds: {
        args: ["ptr", "f64", "f64", "f64", "f64", "f64", "f64", "f64", "f64"], returns: "void",
      },
      dd_accessibility_destroy: { args: ["ptr"], returns: "void" },
    }) as unknown as { symbols: AccessibilitySymbols };
  } catch (e) {
    log.warn("a11y", formatNativeLibraryError(path, libName, e));
    return null;
  }

  const sym = lib.symbols;
  if (!sym.dd_accessibility_backend_available()) return null;
  const handle = sym.dd_accessibility_create();
  if (!handle) return null;
  let destroyed = false;

  return {
    backend: linux ? "atspi" : process.platform === "win32" ? "uia" : "nsaccessibility",
    updateJson(json) {
      if (destroyed) return false;
      const bytes = encoder.encode(json);
      const rc = sym.dd_accessibility_update(handle, ptr(bytes), bytes.byteLength);
      if (rc !== 0 && rc !== -2) log.warn("a11y", `tree update rejected (rc ${rc})`);
      return rc === 0;
    },
    pollEvents() {
      if (destroyed) return [];
      const p = sym.dd_accessibility_poll_events(handle);
      if (!p) return [];
      const len = Number(sym.dd_accessibility_events_len(handle));
      if (!len) return [];
      try {
        const parsed = JSON.parse(decoder.decode(readMappedRange(p, len)));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },
    setWindowFocus(focused) {
      if (!destroyed) sym.dd_accessibility_set_window_focus(handle, focused ? 1 : 0);
    },
    setWindowBounds(outer, inner) {
      if (destroyed) return;
      sym.dd_accessibility_set_window_bounds(
        handle,
        outer.x0, outer.y0, outer.x1, outer.y1,
        inner.x0, inner.y0, inner.x1, inner.y1,
      );
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      sym.dd_accessibility_destroy(handle);
    },
  };
}
