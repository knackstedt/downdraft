// ============================================================================
// shell-integration.ts — badge + taskbar progress facade
//
// macOS badges and Windows progress are native FFI calls. Linux uses the
// de-facto Unity launcher DBus API (also implemented by KDE) through gdbus:
// there is no cross-desktop standard, so unsupported sessions simply return
// false rather than pretending the state landed.
// ============================================================================

import type { AppTaskbarProgressState } from "@downdraft/engine/app/shared/types";
import { spawnSync } from "node:child_process";
import { winShellIntegration } from "../window/window-ffi";

export interface ShellIntegrationOptions {
  /** Reverse-DNS desktop-entry id used in the Linux application:// URI. */
  desktopAppId: string;
  /** Primary/secondary window handle progress applies to on Windows. */
  windowHandle: number;
}

function gvariantString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function gdbusAvailable(): boolean {
  try {
    const r = spawnSync("gdbus", ["help"], { stdio: "ignore", timeout: 250 });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

export class ShellIntegration {
  private linuxLauncherUri: string;
  private windowHandle: number;

  constructor(opts: ShellIntegrationOptions) {
    const id = opts.desktopAppId.endsWith(".desktop") ? opts.desktopAppId : `${opts.desktopAppId}.desktop`;
    this.linuxLauncherUri = `application://${id}`;
    this.windowHandle = opts.windowHandle;
  }

  private emitUnity(entries: Record<string, string>): boolean {
    if (process.platform !== "linux" || !gdbusAvailable()) return false;
    const body = Object.entries(entries).map(([k, v]) => `'${k}': <${v}>`).join(", ");
    try {
      const r = spawnSync("gdbus", [
        "emit",
        "--session",
        "--object-path", "/com/canonical/Unity/LauncherEntry",
        "--signal", "com.canonical.Unity.LauncherEntry.Update",
        gvariantString(this.linuxLauncherUri),
        `{${body}}`,
      ], { stdio: "ignore", timeout: 750 });
      return !r.error && r.status === 0;
    } catch {
      return false;
    }
  }

  /** Numeric badge count. macOS renders it as the dock badge; Linux sends
   *  Unity count/count-visible. Null or <=0 clears. */
  setBadgeCount(count: number | null): boolean {
    const value = count == null ? "" : String(Math.max(0, Math.floor(count)));
    const native = winShellIntegration.dd_desktop_set_badge?.(value);
    if (native === 1) return true;
    if (process.platform !== "linux") return false;
    const n = count == null ? 0 : Math.max(0, Math.floor(count));
    return this.emitUnity({
      count: `int64 ${n}`,
      "count-visible": n > 0 ? "true" : "false",
    });
  }

  /** Progress 0..1; null clears. Linux ignores paused/error coloring because
   *  the Unity API exposes only one progress visual. */
  setTaskbarProgress(progress: number | null, state: AppTaskbarProgressState = "normal"): boolean {
    const stateCode = progress == null || state === "none"
      ? 0
      : state === "normal"
        ? 1
        : state === "indeterminate"
          ? 2
          : state === "paused"
            ? 3
            : 4;
    const permille = progress == null || !Number.isFinite(progress)
      ? 0
      : Math.round(Math.max(0, Math.min(1, progress)) * 1000);
    const native = winShellIntegration.dd_desktop_set_progress?.(this.windowHandle, stateCode, permille);
    if (native === 1) return true;
    if (process.platform !== "linux") return false;

    if (stateCode === 0) {
      return this.emitUnity({
        progress: "double 0.0",
        "progress-visible": "false",
      });
    }
    // Indeterminate has no Unity equivalent. Keep the bar visible at zero —
    // at least long-running work is surfaced — but do not fabricate a value.
    const value = stateCode === 2 ? 0 : permille / 1000;
    return this.emitUnity({
      progress: `double ${value.toFixed(4)}`,
      "progress-visible": "true",
    });
  }
}
