// ============================================================================
// native-bridge.ts — HostAPI implementation for the native host
//
// Single-process architecture: every method is a direct local call — saves
// hit FileSaveStore in-process, screenshots are GPU readbacks, MCP requests
// are plain function calls.
//
// The bridge is assigned to `globalThis.downdraft` by createNativeHost()
// BEFORE app modules evaluate their `downdraft` accessor (the accessor is a
// lazy Proxy, so install order only needs to precede first use).
// ============================================================================

import { collectHostFeatureLog } from "@downdraft/engine/app/shared/feature-log";
import { queryNvidiaSmi } from "@downdraft/engine/app/shared/gpu-info";
import type {
    DisplayInfoData,
    DisplayMetricsChangedData,
    HostAPI,
    HostGpuInfo,
    HostOsrAPI,
    HostTheme,
    ImportCacheEntry,
    McpRequest,
    McpResponse,
    PerfStatsData,
    ProcessStatsData,
    SimReadyData
} from "@downdraft/engine/app/shared/types";
import { NATIVE_HOST_CAPABILITIES } from "@downdraft/engine/platform/runtime";
import type { FeatureLogData } from "@downdraft/engine/util/feature-log";
import { createLogger } from "@downdraft/engine/util/logger";
import { spawn } from "node:child_process";
import { WgpuDevice } from "../gpu/wgpu-wrapper";
import { addCrashFeatureLog } from "../host-lifecycle";
import { requestAppRestart } from "../native-restart";
import { createNativeOsrHost } from "../osr/native-osr-host";
import { isPackaged } from "../packaged";
import { encodePNG } from "../screenshot/screenshot";
import { HostSaveStore } from "../services/host-save-store";
import type { HostServices } from "../services/host-services";
import { createWebUiHost } from "../webui/webui-host";
import { globalHotkeySupported, registerGlobalHotkey } from "../window/global-hotkeys";
import type { NativeSurface } from "../window/native-surface";
import type { NativeWindow } from "../window/native-window";
import { createNativeDialogs } from "./dialogs";
import { createNativeMenus } from "./menus";
import { parseLaunchInputs } from "./launch-inputs";
import { createOsIntegration } from "./os-integration";
import { createAppSettings } from "./settings";
import { ShellIntegration } from "./shell-integration";
import { onSecondInstance as onSecondInstanceLock } from "./singleton-lock";
import { createNativeTray } from "./tray";
import { resolveAppDirs } from "./user-data-dir";

const log = createLogger("info");

export interface NativeBridgeOptions {
  /** Per-app application identifier — scopes saves/cache/state dirs. */
  appId: string;
  /** Linux desktop-entry identity used for launcher integration. Defaults
   *  to appId when omitted. */
  desktopAppId?: string;
  window: NativeWindow;
  surface: NativeSurface;
  device: WgpuDevice;
  adapter: { info?: { vendor?: string; architecture?: string; device?: string; description?: string } };
  isDev?: boolean;
  /** Extra host flag names recorded in the feature log (e.g. shim options). */
  hostFlags?: string[];
  /** Host services handle (save store + import cache). Created by
   *  createNativeHost — worker-backed by default so blocking I/O stays
   *  off the frame thread. */
  services: HostServices;
}

type Emitter = Map<string, Set<(data: unknown) => void>>;

/**
 * Create the native `downdraft` bridge. Returns the API object plus a
 * `dispose()` that tears down intervals and the import cache.
 */
export function createNativeBridge(opts: NativeBridgeOptions): HostAPI & { dispose(): void } {
  const deterministic = process.env.DOWNDRAFT_DETERMINISTIC === "1";
  const isDev = opts.isDev ?? !isPackaged();

  // ── Event emitter registry (host→engine events are direct emits) ──
  const emitters: Emitter = new Map();
  const on = (channel: string, cb: (data: never) => void): (() => void) => {
    let set = emitters.get(channel);
    if (!set) { set = new Set(); emitters.set(channel, set); }
    const fn = cb as (data: unknown) => void;
    set.add(fn);
    return () => set.delete(fn);
  };
  const emit = (channel: string, data: unknown) => {
    (emitters.get(channel) ?? []).forEach((cb) => {
      try { cb(data); } catch (e) { log.error("bridge", `listener error on ${channel}: ${e}`); }
    });
  };

  // Display-metrics emission. winit's ScaleFactorChanged covers OS scale
  // changes and most monitor crossings; the moved-handler re-query is a
  // fallback for backends that don't deliver it. Emitted only on change.
  let lastScaleFactor: number | null = null;
  const checkScaleFactor = (reported?: number) => {
    const scaleFactor = reported ?? opts.window.getDisplayInfo().scaleFactor;
    if (!(scaleFactor > 0)) return;
    if (lastScaleFactor === null) {
      // First observation is the boot baseline, not a change.
      lastScaleFactor = scaleFactor;
      return;
    }
    if (scaleFactor !== lastScaleFactor) {
      lastScaleFactor = scaleFactor;
      emit("display-metrics-changed", { scaleFactor } satisfies DisplayMetricsChangedData);
    }
  };
  opts.window.addEventListener("scale-changed", (e: { scaleFactor?: number }) => {
    checkScaleFactor(e.scaleFactor);
  });
  opts.window.addEventListener("moved", () => {
    emit("display-info", { refreshRate: opts.window.getDisplayInfo().refreshRate } satisfies DisplayInfoData);
    checkScaleFactor();
  });
  opts.window.addEventListener("themechanged", (e: { theme: HostTheme }) => {
    emit("theme-changed", e.theme);
  });

  // ── Native dialogs/notifications (optional FFI group — the helper
  //  degrades to null/false when the cdylib predates it) ──
  const dialogs = createNativeDialogs(opts.window);

  // ── Native app menus (muda — win/mac native; the "inwindow" return
  //  routes apps to the html-ui kit MenuBar fallback on Linux/Android) ──
  const menus = createNativeMenus(opts.window, emit);

  // ── System tray (tray-icon — win/mac native, Linux SNI-over-DBus via
  //  ksni; create() returns false where no backend exists) ──
  const tray = createNativeTray(opts.window, (cb) => on("menu-action", cb));

  // ── App paths + typed settings (<configDir>/settings.json, atomic
  //  debounced writes, same-process watch) ──
  const paths = resolveAppDirs(opts.appId);
  const settings = createAppSettings(paths.configDir);
  const osIntegration = createOsIntegration(opts.appId);
  const shellIntegration = new ShellIntegration({
    desktopAppId: opts.desktopAppId ?? opts.appId,
    windowHandle: opts.window.windowHandle,
  });

  // ── Services (save store + import cache) — worker-backed by default ──
  const services = opts.services;
  services.onWarning((w) => log.warn("save", `[${w.kind}] slot='${w.slot}': ${w.message}`));

  // ── Feature log (collected once, served forever) ──
  const adapterInfo = opts.adapter?.info;
  const featureLog: FeatureLogData = collectHostFeatureLog({
    isDev,
    deterministic,
    flags: opts.hostFlags ?? [],
    gpuDevice: adapterInfo?.device ?? adapterInfo?.description ?? null,
    gpuDriverVersion: null,
    scope: "host",
  });
  // Fatal-error dialog includes this line (host-lifecycle.ts) — it replaces
  // the GPU-less baseline the error handlers registered at install time.
  addCrashFeatureLog(() => featureLog);

  // ── Perf stats emitter (lazy — only when a listener registers) ──
  let perfTimer: ReturnType<typeof setInterval> | null = null;
  const ensurePerfStats = () => {
    if (perfTimer) return;
    let lastCpu = process.cpuUsage();
    let lastTime = Date.now();
    perfTimer = setInterval(() => {
      const now = Date.now();
      const cpu = process.cpuUsage(lastCpu);
      const mem = process.memoryUsage();
      lastCpu = process.cpuUsage();
      const wallUs = Math.max(1, (now - lastTime) * 1000);
      lastTime = now;
      emit("perf-stats", {
        cpuPercent: Math.min(100, ((cpu.user + cpu.system) / wallUs) * 100),
        memUsedMB: mem.rss / (1024 * 1024),
        heapUsedMB: mem.heapUsed / (1024 * 1024),
        heapTotalMB: mem.heapTotal / (1024 * 1024),
        externalMB: mem.external / (1024 * 1024),
        timestamp: now,
      } satisfies PerfStatsData);
    }, 2000);
    perfTimer.unref?.();
  };

  // ── OSR: Blitz-backed native panels (see osr/native-osr-host.ts) ──
  const osrHost = createNativeOsrHost();
  const osrApi: HostOsrAPI = osrHost.api;
  if (osrHost.available) {
    (globalThis as Record<string, unknown>).__ddOsrAvailable = true;
  }

  // ── WebUI: heavyweight real-browser tier (CEF desktop / WPE android).
  //  Backend resolves createWebUi opts > CLI-forwarded/env DD_WEBUI_BACKEND >
  //  platform default; "none" or a missing cdylib leaves webui undefined.
  //  The host is a lazy facade — the cdylib's ~200MB of libcef + helper
  //  processes only load when a view is actually created, so the tier is
  //  opt-in by use and idle hosts pay nothing. ──
  const webuiHost = createWebUiHost();
  if (webuiHost?.available) {
    (globalThis as Record<string, unknown>).__ddWebUiBackend = webuiHost.backend;
  }

  let fullscreen = false;
  const simReadyData: SimReadyData = { isDev, deterministic };

  // Deep links and file associations arrive as argv on Linux/Windows. The
  // initial context is stable for the process; later single-instance handoffs
  // are re-parsed in their own cwd and emitted as launch-input events.
  const initialLaunchContext = parseLaunchInputs(process.argv, process.cwd(), false);
  onSecondInstanceLock((data) => {
    emit("launch-inputs", parseLaunchInputs(data.argv, data.cwd, true));
  });

  const bridge: HostAPI & { dispose(): void } = {
    capabilities: NATIVE_HOST_CAPABILITIES,
    // Typed host save store — the native save path. Real SaveState in,
    // real SaveResult/LoadResult out; no JSON boundary.
    saveStore: new HostSaveStore(services.api, (cb) => services.onWarning(cb)),
    // ── Saves: routed through HostServices (services worker by default) ──
    saveAppState: (slotName, stateJson, saveOpts) =>
      services.api.saveApp(slotName, stateJson, saveOpts),
    loadAppState: (slotName, loadOpts) => services.api.loadApp(slotName, loadOpts),
    deleteAppState: (slotName) => services.api.deleteSave(slotName),
    listSaveSlots: () => services.api.listSaves(),
    listSaveGenerations: (slotName) => services.api.listGenerations(slotName),
    deleteSaveGeneration: (slotName, gen) => services.api.deleteGeneration(slotName, gen),
    setThumbnail: (slotName, data) => services.api.setThumbnail(slotName, data),
    getThumbnail: (slotName) => services.api.getThumbnail(slotName),
    setSaveProperties: (slotName, props) => services.api.setProperties(slotName, props),
    getSaveProperties: (slotName) => services.api.getProperties(slotName),

    // ── App lifecycle ──
    quit: async () => {
      opts.window.requestQuit();
    },
    requestRestart: (reason: string) => requestAppRestart(reason),
    // Single process — the caller already applied the flag locally; these
    // exist to relay intent to subscribers (devtools overlay, app UI).
    setDebugMode: (enabled: boolean) => {
      emit("debug-mode", enabled);
    },
    toggleDevtools: () => {
      emit("devtools-toggle", undefined);
    },
    toggleFullscreen: () => {
      fullscreen = !fullscreen;
      opts.window.setFullscreen(fullscreen);
    },

    // ── Display info ──
    getDisplayInfo: async (): Promise<DisplayInfoData> => ({
      refreshRate: opts.window.getDisplayInfo().refreshRate,
    }),

    // ── External URLs ──
    openExternal: (url: string) => {
      openExternal(url);
    },

    // ── Dialogs, notifications, theme ──
    showOpenDialog: (dialogOpts) => dialogs.showOpenDialog(dialogOpts),
    showSaveDialog: (dialogOpts) => dialogs.showSaveDialog(dialogOpts),
    pickFolder: (dialogOpts) => dialogs.pickFolder(dialogOpts),
    showMessageBox: (dialogOpts) => dialogs.showMessageBox(dialogOpts),
    notify: (notifyOpts) => dialogs.notify(notifyOpts),
    getTheme: () => opts.window.getTheme(),
    onThemeChanged: (cb: (theme: HostTheme) => void) => on("theme-changed", cb),

    setMenu: (model) => menus.setMenu(model),
    setMenuItemEnabled: (id, enabled) => menus.setMenuItemEnabled(id, enabled),
    setMenuItemChecked: (id, checked) => menus.setMenuItemChecked(id, checked),
    showContextMenu: (x, y, model) => menus.showContextMenu(x, y, model),
    onMenuAction: (cb: (id: string) => void) => on("menu-action", cb),

    tray,
    onSecondInstance: (cb) => onSecondInstanceLock(cb),
    getLaunchContext: () => initialLaunchContext,
    onLaunchInputs: (cb) => on("launch-inputs", cb),
    registerUrlScheme: (schemeOpts) => osIntegration.registerUrlScheme(schemeOpts),
    unregisterUrlScheme: (scheme) => osIntegration.unregisterUrlScheme(scheme),
    registerFileType: (fileOpts) => osIntegration.registerFileType(fileOpts),
    unregisterFileType: (extension, progid) => osIntegration.unregisterFileType(extension, progid),
    setBadgeCount: (count) => shellIntegration.setBadgeCount(count),
    setTaskbarProgress: (progress, state) => shellIntegration.setTaskbarProgress(progress, state),
    registerGlobalHotkey: (accelerator, callback, hotkeyOpts) => registerGlobalHotkey(accelerator, callback, hotkeyOpts),
    globalHotkeySupported: () => globalHotkeySupported(),
    paths,
    settings,

    // ── GPU info ──
    getGPUSystemInfo: () => queryNvidiaSmi(),
    getGpuInfo: async (): Promise<HostGpuInfo | null> => {
      const info = adapterInfo;
      return {
        vendor: info?.vendor ?? "",
        architecture: info?.architecture ?? "",
        device: info?.device ?? info?.description ?? "",
        description: info?.description ?? "",
        backend: "wgpu",
        features: [...(opts.device.features ?? [])],
      };
    },

    // ── Feature log ──
    getFeatureLog: async () => featureLog,

    // ── Frame capture: deferred GPU readback of the next presented frame.
    // Copying the swapchain texture is only valid inside a frame before
    // present() — captureNextFrame() schedules the copy there. ──
    captureFrame: async (): Promise<ArrayBuffer | null> => {
      try {
        // Subscribe BEFORE requesting a frame — the copy must be registered
        // when present() runs. __ddRequestFrame (installed by
        // runNativeAppModule) forces an on-demand frame when the render
        // loop is stopped (deterministic/test mode); on a live loop it
        // just makes the capture fresh.
        const pending = opts.surface.captureNextFrame();
        try { (globalThis as any).__ddRequestFrame?.(); } catch { /* no-op */ }
        const rgba = await pending;
        if (!rgba) return null;
        const png = encodePNG(opts.surface.width, opts.surface.height, rgba);
        return png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer;
      } catch (e) {
        log.warn("bridge", `captureFrame failed: ${(e as Error).message}`);
        return null;
      }
    },

    // ── Process stats — single process, real Bun metrics. ──
    getProcessStats: async (): Promise<ProcessStatsData> => {
      const mem = process.memoryUsage();
      const cpu = process.cpuUsage();
      return {
        timestamp: Date.now(),
        rss: mem.rss,
        heapTotal: mem.heapTotal,
        heapUsed: mem.heapUsed,
        external: mem.external,
        arrayBuffers: mem.arrayBuffers ?? 0,
        cpuUser: cpu.user,
        cpuSystem: cpu.system,
        uptimeSec: process.uptime(),
      };
    },

    // ── Import cache (through HostServices — SQLite lives off-thread) ──
    importCacheGet: (modelPath: string): Promise<ImportCacheEntry | null> =>
      services.api.importCacheGet(modelPath),
    importCacheSet: (modelPath: string, entry: ImportCacheEntry): Promise<void> =>
      services.api.importCacheSet(modelPath, entry),
    importCacheInvalidate: (modelPath: string): Promise<void> =>
      services.api.importCacheInvalidate(modelPath),

    // ── Typed event subscriptions (each returns an unsubscribe fn) ──
    onSimReady: (cb: (data: SimReadyData) => void) => {
      // Single process: sim-ready data is known at bridge creation — the
      // app's startApp() calls this after boot, so defer to a microtask
      // to preserve the post-load timing semantics callers expect.
      queueMicrotask(() => cb(simReadyData));
      return () => {};
    },
    onDisplayInfo: (cb: (data: DisplayInfoData) => void) => on("display-info", cb),
    onDisplayMetricsChanged: (cb: (data: DisplayMetricsChangedData) => void) => on("display-metrics-changed", cb),
    onPerfStats: (cb: (data: PerfStatsData) => void) => { const off = on("perf-stats", cb); ensurePerfStats(); return off; },
    onDebugMode: (cb: (enabled: boolean) => void) => on("debug-mode", cb),
    onDevtoolsToggle: (cb: () => void) => on("devtools-toggle", cb),

    osr: osrApi,
    // Heavyweight browser-backed UI — undefined when no backend cdylib is
    // staged or DD_WEBUI_BACKEND=none (apps gate on its presence).
    ...(webuiHost?.available ? { webui: webuiHost.api } : {}),
    // rawInput is intentionally absent: native relative-mouse grab covers
    // pointer-lock semantics without a native addon.
    deterministic,

    // ── MCP: register the renderer-side harness handler in a slot the
    // native MCP transport (mcp/native-mcp.ts) calls directly. ──
    onMcpRequest: (cb: (request: McpRequest) => Promise<McpResponse>) => {
      (globalThis as Record<string, unknown>).__ddMcpHandler = cb;
      return () => {
        // Session teardown unsubscribes dead-generation handlers — clear the
        // slot only if it's still ours (a newer session may have replaced it).
        if ((globalThis as Record<string, unknown>).__ddMcpHandler === cb) {
          delete (globalThis as Record<string, unknown>).__ddMcpHandler;
        }
      };
    },

    dispose(): void {
      if (perfTimer) { clearInterval(perfTimer); perfTimer = null; }
      osrHost.dispose();
      webuiHost?.dispose();
      void services.dispose();
      emitters.clear();
      delete (globalThis as Record<string, unknown>).__ddMcpHandler;
    },
  };

  return bridge;
}

function openExternal(url: string): void {
  const cmd = process.platform === "win32" ? "cmd"
    : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch (e) {
    log.warn("bridge", `openExternal failed for ${url}: ${(e as Error).message}`);
  }
}
