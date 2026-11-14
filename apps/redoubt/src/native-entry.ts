import { createLogger } from "@downdraft/engine/util/logger";
import { runNativeAppModule } from "@downdraft/platform-native";
import { appModule } from "./app-module";

const log = createLogger();

// Bun's process.env writes don't reach the native lib's getenv() — write the
// real environ via libc setenv (same pattern as DD_APP_ICON in anableps).
async function setNativeEnv(name: string, value: string): Promise<void> {
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const libc = dlopen("libc.so.6", {
      setenv: { args: [FFIType.cstring, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
    });
    libc.symbols.setenv(
      Buffer.from(`${name}\0`, "utf8"), Buffer.from(`${value}\0`, "utf8"), 1,
    );
  } catch { /* non-bun/non-linux — shell env still applies */ }
}

// winit's X11 scale pick intermittently resolves a sub-1 Xft.dpi (~82dpi via
// XSETTINGS) and rasterizes the whole UI at ~0.86 — fractional-pixel text and
// a shrunken window. Pin integer scale unless the user overrides; a real
// HiDPI setup can still pass WINIT_X11_SCALE_FACTOR=2 explicitly.
if (!process.env.WINIT_X11_SCALE_FACTOR) await setNativeEnv("WINIT_X11_SCALE_FACTOR", "1");

// Redoubt — backup tool frontend. The window is a thin client for `redoubtd`
// (the Rust daemon that owns scheduling, retention, keys and mounts): closing
// it hides the window (closePolicy "explicit"), backups keep running in the
// daemon. Quit is explicit via the File menu / tray "Quit".
// `draft dev --app redoubt` runs it.

await runNativeAppModule(appModule, {
  title: "Redoubt",
  appId: "downdraft-redoubt",
  closePolicy: "explicit",
}).catch((e) => {
  log.error("boot", `fatal: ${e}`);
  process.exit(1);
});
