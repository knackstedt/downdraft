// ============================================================================
// early-host.ts — slim early boot for the dev shell
//
// The biggest perceived-boot cost under `draft dev` is the ModuleRunner
// transform of the module graph — seconds before createNativeHost() can even
// start, with no window on screen. This module imports ONLY the window + wgpu
// slice (no bridge/services/mcp/polyfills), so its graph transforms in a
// fraction of that time:
//
//   1. window maps + event loop pumps  →  WM sees a live app immediately
//   2. adapter + device resolve on the async FFI path (JS thread stays free)
//   3. surface configures + splash attaches → first presented frame early
//   4. parts land on globalThis.__ddEarlyHost; the entry's OWN
//      createNativeHost() call awaits __ddEarlyHostPromise and adopts them —
//      exactly one createNativeHost call, zero duplicate windows/devices.
//
// Identity reconciliation (title/size/focus) happens in createNativeHost's
// adoption path — this file only knows downdraft.config.json's "native" block.
// ============================================================================

import { acquireSingleInstanceLock } from "../bridge/singleton-lock";
import { isHeadlessWindowRequested, NativeWindow } from "../window/native-window";
import { SplashScreen } from "../window/splash-screen";
// wgpu-device + adapter-boot stay DYNAMIC — they're the heavy end of the
// shim graph, and the whole point of this module is that the window maps
// before that graph finishes transforming. See bootEarlyHost below.
import type { GpuBootPlan } from "../gpu/adapter-policy";
import type { WgpuAdapter, WgpuDevice, WgpuGPU } from "../gpu/wgpu-device";

export interface EarlyHostWindowConfig {
  title: string;
  width?: number;
  height?: number;
  focused?: boolean;
  hidden?: boolean;
  skipTaskbar?: boolean;
}

/** The pieces createNativeHost() may adopt instead of rebuilding. */
export interface EarlyHostParts {
  window: NativeWindow;
  gpu: WgpuGPU;
  adapter: WgpuAdapter | null;
  device: WgpuDevice | null;
  /** The GPU boot plan — handed to the adopting createNativeHost so its
   *  teardown can disarm the crash sentinel. */
  gpuPlan: GpuBootPlan | null;
  /** True when the surface ctx was configured + splash attached — the host
   *  skips its own configure when adopting. */
  surfaceConfigured: boolean;
}

/**
 * Boot the slim slice and stash the parts on globalThis.__ddEarlyHost.
 * Never throws — on failure returns null (and destroys any window it made)
 * so the entry's createNativeHost() falls back to a full fresh build.
 */
export async function bootEarlyHost(cfg: {
  window: EarlyHostWindowConfig;
  appId?: string;
  /** Linux desktop-entry identity (Wayland app_id / X11 WM_CLASS). Defaults
   *  to appId; unlike appId it does not scope storage or instance locking. */
  desktopAppId?: string;
  splash?: boolean;
  singleInstance?: boolean;
}): Promise<EarlyHostParts | null> {
  // Optional single-instance BEFORE the window: a refused second instance
  // must exit without ever mapping one. createNativeHost re-acquires — same
  // PID is a no-op reclaim. The lock is opt-in; appId alone only scopes
  // storage and instance identity.
  const deterministic = process.env.DOWNDRAFT_DETERMINISTIC === "1";
  if (cfg.appId && cfg.singleInstance === true && !deterministic && !(await acquireSingleInstanceLock(cfg.appId))) {
    return null;
  }
  let window: NativeWindow | null = null;
  try {
    window = new NativeWindow({
      title: cfg.window.title,
      width: cfg.window.width ?? 1280,
      height: cfg.window.height ?? 720,
      focused: cfg.window.focused,
      hidden: cfg.window.hidden === true || isHeadlessWindowRequested(),
      skipTaskbar: cfg.window.skipTaskbar,
      // Desktop identity baked into the winit attrs (Wayland app_id /
      // X11 WM_CLASS) so dev-run apps don't all collapse into one taskbar
      // group. Storage/locking still use cfg.appId above.
      appId: cfg.desktopAppId ?? cfg.appId,
    });
    const surface = window.getSurface();
    (globalThis as any).__nativeWindow = window;

    // Pump the event loop NOW — the window responds to the WM while the GPU
    // wait + remaining transforms run, instead of sitting dead-mapped.
    window.start();

    // The window is already live; only now pull the wgpu-device graph —
    // its transform overlaps the WM-visible window instead of blocking it.
    const { WgpuGPU } = await import("../gpu/wgpu-device");
    const { acquireAdapterAndDevice } = await import("../gpu/adapter-boot");
    const { applyStickyIcdFilter } = await import("../gpu/icd-sticky");
    applyStickyIcdFilter({ appId: cfg.appId });
    const gpu = new WgpuGPU();
    (globalThis as any).__wgpuInstancePtr = gpu.getInstancePtr();

    const acquired = await acquireAdapterAndDevice(gpu, { appId: cfg.appId, window });
    // The GL fallback tier may have won on a second wgpu instance — the
    // parts carry the winner so native-host installs it (not the dead one).
    const winnerGpu = acquired?.gpu ?? gpu;
    const adapter = acquired?.adapter ?? null;
    const device = acquired?.device ?? null;
    // Hand the sentinel's healthy hook to the first presented frame — the
    // splash presents through the same canvas context.
    if (acquired) (globalThis as any).__ddGpuBootHealthy = acquired.plan.markHealthy;

    let surfaceConfigured = false;
    if (device) {
      const ctx = surface.getContext("webgpu")!;
      const format = winnerGpu.getPreferredCanvasFormat();
      ctx.configure({ device: device as unknown as GPUDevice, format, usage: 0x0010 | 0x0002 | 0x0001 });
      surfaceConfigured = true;
      if (cfg.splash !== false) {
        try { window.attachSplash(new SplashScreen(window, surface)); } catch { /* best-effort */ }
      }
    }

    const parts: EarlyHostParts = {
      window, gpu: winnerGpu, adapter, device,
      gpuPlan: acquired?.plan ?? null,
      surfaceConfigured,
    };
    (globalThis as any).__ddEarlyHost = parts;
    return parts;
  } catch {
    try { window?.destroy(); } catch { /* best-effort */ }
    return null;
  }
}
