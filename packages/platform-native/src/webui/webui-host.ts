// ============================================================================
// webui-host.ts — HostWebUIAPI implementation over the dd_webui_* cdylibs
//
// One host per backend (CEF desktop / WPE linux+android). Views are
// dedicated full-size browser pages — the renderer side pulls dirty BGRA
// frames into GPU textures (screen-space panels composite via PanelBlitPass,
// world-space via WorldSpaceUIPass) and routes input back through the same
// OSR-shaped contract.
//
// Absent backend → createWebUiHost returns { available:false } and the
// bridge leaves `downdraft.webui` undefined — apps gate on presence, so a
// missing cdylib never crashes the host.
//
// The tier is opt-in by use: the cdylib links its runtime eagerly
// (NEEDED libcef.so ≈125MB RSS) and global_init spawns helper processes +
// GPU state (~75MB more), so neither the dlopen nor the init runs until the
// first createView. Hosts that never mount a webui view pay only a path
// probe.
// ============================================================================

import type { WebUiGlobalInitOpts } from "@downdraft/engine/libraries/webui";
import {
    findWebUiLibrary,
    loadWebUiLib,
    resolveWebUiBackend,
    webUiGlobalInit,
    webUiGlobalShutdown,
    webUiLoadError,
    WebUIView
} from "@downdraft/engine/libraries/webui";
import type {
    WebUiBackend,
    WebUiHostBridge,
    WebUiInputEvent,
    WebUiViewConfig,
    WebUiViewStatus,
} from "@downdraft/engine/libraries/webui/types";
import { findPackageRoot } from "@downdraft/engine/platform/pkg-root";
import { createLogger } from "@downdraft/engine/util/logger";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const log = createLogger("info");

// import.meta.url is per-module — the __dirname global is the entry file's
// dir, which poisons findPackageRoot when the entry lives outside the repo.
const _dirname = (() => {
  try {
    const p = fileURLToPath(import.meta.url);
    if (p) return dirname(p);
  } catch { /* non-file URL — bundled */ }
  return typeof (globalThis as any).__dirname !== "undefined"
    ? (globalThis as any).__dirname
    : "";
})();

export interface WebUiHost {
  api: WebUiHostBridge;
  /** False when the backend cdylib is missing or global_init failed — the
   *  bridge then leaves downdraft.webui unset. */
  available: boolean;
  backend: WebUiBackend;
  dispose(): void;
}

// ── Runtime-dir resolution ──
// CEF needs its whole runtime tree (libcef.so + .pak/.dat/icudtl + helper);
// WPE needs its SDK prefix (libWPEWebKit + GIO modules + aux processes).
// Resolution mirrors lib-paths ordering: env override → packaged layout →
// dev vendored tree.
function platKey(): string {
  return `${process.platform}-${process.arch}`;
}

function findBackendRuntimeDir(backend: WebUiBackend, libPath: string): string | undefined {
  const envVar = backend === "cef" ? "DD_WEBUI_CEF_DIR" : "DD_WEBUI_WPE_PREFIX";
  const env = process.env[envVar];
  if (env && existsSync(env)) return env;
  const cefRuntimeFile = process.platform === "win32" ? "libcef.dll" : "libcef.so";
  const complete = (dir: string) => existsSync(dir)
    && (backend !== "cef" || existsSync(join(dir, cefRuntimeFile)));
  // The optional npm package, build-native dist dir, and packaged app all
  // keep the runtime flat beside the resolved cdylib.
  const libDir = dirname(libPath);
  if (complete(libDir)) return libDir;
  const dirName = backend === "cef" ? `cef-${platKey()}` : `wpe-${platKey()}`;
  const candidates = [
    // Alternate nested layouts used by local experiments.
    join(dirname(process.execPath), "native", backend),
    // Dev layout: packages/engine/libraries/webui/vendor/<backend>-<plat>/
    join(findPackageRoot(_dirname), "libraries", "webui", "vendor", dirName),
    join(libDir, backend),
  ];
  return candidates.find(complete);
}

/** Chromium stderr verbosity — the ABI levels are 0=verbose 1=info
 *  2=warning 3=error 4=fatal. Default fatal: ERROR-level Chromium messages
 *  are internal subsystem noise (they fire on normal init/shutdown), while
 *  genuine failures surface through status/console events. */
function webUiLogLevelEnv(): number {
  const v = (process.env.DD_WEBUI_LOG ?? "").toLowerCase();
  if (v === "verbose" || v === "1" || v === "true") return 0;
  if (v === "info") return 1;
  if (v === "warning" || v === "warn") return 2;
  if (v === "error") return 3;
  return 4;
}

// ── Per-backend host cache (forBackend reuses hosts) ──
const hosts = new Map<WebUiBackend, WebUiHost | null>();

/** Resolve + create the host for a backend. `explicit` overrides env —
 *  null backend → host creation is skipped (DD_WEBUI_BACKEND=none).
 *  Only a path probe runs here — the cdylib dlopen + global_init defer to
 *  the first createView so an unused webui tier costs nothing. */
export function createWebUiHost(opts: {
  backend?: WebUiBackend | "auto" | "none" | null;
  init?: WebUiGlobalInitOpts;
} = {}): WebUiHost | null {
  const backend = resolveWebUiBackend(opts.backend);
  if (!backend) return null;
  if (hosts.has(backend)) return hosts.get(backend)!;
  if (!findWebUiLibrary(backend)) {
    log.debug("webui", `libdowndraft_webui_${backend} not staged — webui tier disabled`);
    hosts.set(backend, null);
    return null;
  }
  const host = buildHost(backend, opts.init);
  hosts.set(backend, host);
  return host;
}

// Browser-style URL normalization — `webkit_web_view_load_uri` (and the CEF
// equivalent) silently fails on bare input like "google.com": the nav call
// "succeeds" yet the view lands on about:blank. Anything carrying an
// explicit scheme passes through untouched; bare hosts get https://, or
// http:// for loopback/RFC1918/.local targets where TLS is rare.
const NAV_EXPLICIT_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const NAV_NONAUTH_RE = /^(about|data|javascript|blob|file|mailto|view-source|chrome|ws|wss):/i;
const NAV_LOCAL_RE = /^(localhost|0\.0\.0\.0|127\.|::1|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|[^/:?#]+\.local)([/:?#]|$)/i;
function normalizeNavUrl(url: string): string {
  const u = url.trim();
  if (!u || NAV_EXPLICIT_RE.test(u) || NAV_NONAUTH_RE.test(u)) return u;
  return (NAV_LOCAL_RE.test(u) ? "http://" : "https://") + u;
}

function buildHost(backend: WebUiBackend, initOpts: WebUiGlobalInitOpts = {}): WebUiHost | null {
  // Lazy backend bring-up — dlopen pulls NEEDED libcef.so (~125MB) and
  // global_init spawns the helper processes + profile (~75MB more), so both
  // wait for the first createView. A staged-but-broken artifact only fails
  // when something actually tries to use it.
  let initState: "pending" | "ready" | "failed" = "pending";
  const ensureReady = (): boolean => {
    if (initState !== "pending") return initState === "ready";
    const entry = loadWebUiLib(backend);
    if (!entry) {
      const why = webUiLoadError(backend);
      log.warn("webui", `libdowndraft_webui_${backend} failed to load — webui tier disabled (${why ?? "dlopen failed"})`);
      initState = "failed";
      return false;
    }
    const runtimeDir = findBackendRuntimeDir(backend, entry.path);
    const init: WebUiGlobalInitOpts = {
      headless: true,
      // Chromium subsystem errors (zygote shutdown noise, gpu-blocklist
      // probing, network-service restarts) are not actionable app errors —
      // fatal-only by default; real page errors arrive through the console
      // event channel. DD_WEBUI_LOG=verbose|info|warning|error re-enables
      // the spew when debugging the browser tier itself.
      logLevel: webUiLogLevelEnv(),
      ...Object.fromEntries(Object.entries(initOpts).filter(([, v]) => v !== undefined)),
    };
    if (backend === "cef") {
      init.cefDir = init.cefDir ?? runtimeDir;
      // The helper binary stages next to the cdylib (build-native `bins`).
      init.helperPath = init.helperPath ?? join(
        dirname(entry.path),
        process.platform === "win32" ? "downdraft_cef_helper.exe" : "downdraft_cef_helper",
      );
      // Per-app CEF profile — the native fallback is a single shared
      // tmp/downdraft-webui-cef dir whose SingletonLock makes the second
      // app's global_init fail ("Opening in existing browser session").
      const userData = process.env.DOWNDRAFT_USER_DATA;
      init.cachePath = init.cachePath
        ?? (userData ? join(userData, "webui-cef") : undefined);
    } else {
      init.wpePrefix = init.wpePrefix ?? runtimeDir;
    }

    if (!webUiGlobalInit(backend, init)) {
      log.warn("webui", `${backend} global_init failed — webui tier disabled`);
      initState = "failed";
      return false;
    }
    initState = "ready";
    return true;
  };

  // ── View registry + event plumbing ──
  const views = new Map<string, WebUIView>();
  const cbs = {
    message: new Map<string, Set<(payload: unknown) => void>>(),
    console: new Map<string, Set<(level: number, text: string) => void>>(),
    cursor: new Map<string, Set<(cursor: string) => void>>(),
    nav: new Map<string, Set<(nav: { url: string; canBack: boolean; canFwd: boolean; loading?: boolean }) => void>>(),
    status: new Map<string, Set<(status: WebUiViewStatus) => void>>(),
  };
  let evalReq = 0;
  const evalPending = new Map<number, { viewId: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const subs = <T>(map: Map<string, Set<T>>, id: string, cb: T): (() => void) => {
    let set = map.get(id);
    if (!set) { set = new Set(); map.set(id, set); }
    set.add(cb);
    return () => set!.delete(cb);
  };

  const drain = (id: string, view: WebUIView) => {
    for (const ev of view.pollEvents()) {
      try {
        switch (ev.t) {
          case "eval": {
            const p = evalPending.get(ev.id);
            if (p) {
              evalPending.delete(ev.id);
              if (ev.ok) {
                try { p.resolve(JSON.parse(ev.v)); }
                catch { p.resolve(ev.v); }
              } else {
                p.reject(new Error(ev.v));
              }
            }
            break;
          }
          case "message":
            cbs.message.get(id)?.forEach((cb) => cb(ev.v));
            break;
          case "console":
            cbs.console.get(id)?.forEach((cb) => cb(ev.lvl, ev.v));
            break;
          case "cursor":
            cbs.cursor.get(id)?.forEach((cb) => cb(ev.v));
            break;
          case "status":
            cbs.status.get(id)?.forEach((cb) => cb(ev.v));
            break;
          case "nav": {
            const nav = { url: ev.url, canBack: ev.canBack, canFwd: ev.canFwd, loading: ev.loading };
            cbs.nav.get(id)?.forEach((cb) => cb(nav));
            // Compatibility: early consumers watched navigation through the
            // pseudo-message channel before onNav existed.
            cbs.message.get(id)?.forEach((cb) => cb({ __nav: { url: ev.url, canBack: ev.canBack, canFwd: ev.canFwd } }));
            break;
          }
          case "load":
            cbs.message.get(id)?.forEach((cb) => cb({ __load: { url: ev.url } }));
            break;
        }
      } catch (e) {
        log.warn("webui", `event dispatch error (${ev.t}): ${(e as Error).message}`);
      }
    }
  };

  // Periodic drain — eval/message latency when nothing is pulling frames.
  // unref'd so it never keeps the process alive.
  const timer = setInterval(() => {
    views.forEach((view, id) => drain(id, view));
  }, 8);
  (timer as { unref?: () => void }).unref?.();

  const api: WebUiHostBridge = {
    backend,

    createView: async (config: WebUiViewConfig): Promise<boolean> => {
      if (!ensureReady()) return false;
      const existing = views.get(config.id);
      if (existing) { existing.destroy(); views.delete(config.id); }
      const view = WebUIView.create(backend, {
        url: config.url,
        html: config.html,
        transparent: config.transparent ?? false,
        interactive: config.interactive ?? true,
        frameRate: config.frameRate,
        colorScheme: config.colorScheme,
        userAgent: config.userAgent,
        maxCrashRetries: config.maxCrashRetries,
        // Host-bridge views are always engine-composited via pullFrame —
        // suppress the Android ASurfaceControl overlay (a surfaced layer
        // would present unpositioned over the app, on top of the panel).
        pullOnly: true,
      }, config.width, config.height, config.scale ?? 1);
      if (!view) return false;
      views.set(config.id, view);
      return true;
    },

    destroyView: async (id: string): Promise<void> => {
      const view = views.get(id);
      if (!view) return;
      views.delete(id);
      view.destroy();
      for (const set of Object.values(cbs)) set.delete(id);
      evalPending.forEach((p, req) => {
        if (p.viewId === id) { evalPending.delete(req); p.reject(new Error("view destroyed")); }
      });
    },

    loadURL: async (id: string, url: string): Promise<void> => {
      views.get(id)?.loadUrl(normalizeNavUrl(url));
    },

    setContent: async (id: string, html: string): Promise<void> => {
      views.get(id)?.setContent(html);
    },

    resize: (id: string, w: number, h: number, scale?: number): void => {
      views.get(id)?.resize(w, h, scale);
    },

    navigate: (id: string, op): void => {
      views.get(id)?.navigate(op);
    },

    setZoom: (id: string, factor: number): void => {
      views.get(id)?.setZoom(factor);
    },

    setFocus: (id: string, focused: boolean): void => {
      views.get(id)?.setFocus(focused);
    },

    setInteractive: (id: string, on: boolean): void => {
      views.get(id)?.setInteractive(on);
    },

    eval: (id: string, js: string): Promise<unknown> => {
      const view = views.get(id);
      if (!view) return Promise.reject(new Error(`no webui view "${id}"`));
      const req = ++evalReq;
      return new Promise((resolve, reject) => {
        evalPending.set(req, { viewId: id, resolve, reject });
        view.eval(req, js);
        // The eval event arrives via poll_events — drain immediately in
        // case nothing else ticks the queue this turn.
        drain(id, view);
      });
    },

    postMessage: (id: string, payload: unknown): void => {
      views.get(id)?.postMessage(payload);
    },

    onMessage: (id, cb) => subs(cbs.message, id, cb),
    onConsole: (id, cb) => subs(cbs.console, id, cb),
    onCursor: (id, cb) => subs(cbs.cursor, id, cb),
    onNav: (id, cb) => subs(cbs.nav, id, cb),
    onStatus: (id, cb) => subs(cbs.status, id, cb),
    setColorScheme: (id, scheme) => { views.get(id)?.setColorScheme(scheme); },

    sendInputEvent: (id: string, ev: WebUiInputEvent): void => {
      const view = views.get(id);
      if (!view) return;
      switch (ev.type) {
        case "mouseMove": view.pointerMove(ev.x, ev.y); break;
        case "mouseLeave": view.pointerLeave(ev.x, ev.y); break;
        case "mouseDown": view.pointerDown(ev.x, ev.y, ev.button); break;
        case "mouseUp": view.pointerUp(ev.x, ev.y, ev.button); break;
        case "mouseWheel": view.wheel(ev.x, ev.y, ev.deltaX ?? 0, ev.deltaY ?? 0); break;
        case "keyDown": view.key(true, ev.key ?? "", ev.code, ev.text, ev.modifiers, ev.repeat); break;
        case "keyUp": view.key(false, ev.key ?? "", ev.code, ev.text, ev.modifiers); break;
        case "touchDown": view.touch("down", ev.touchId ?? 0, ev.x, ev.y); break;
        case "touchMove": view.touch("move", ev.touchId ?? 0, ev.x, ev.y); break;
        case "touchUp": view.touch("up", ev.touchId ?? 0, ev.x, ev.y); break;
        case "touchCancel": view.touch("cancel", ev.touchId ?? 0, ev.x, ev.y); break;
        case "imePreedit": view.ime("preedit", ev.text ?? ""); break;
        case "imeCommit": view.ime("commit", ev.text ?? ""); break;
        case "imeCancel": view.ime("cancel", ev.text ?? ""); break;
      }
    },

    pullFrame: (id: string): Uint8Array | null => {
      const view = views.get(id);
      if (!view) return null;
      drain(id, view);
      return view.pullFrame();
    },

    frameRect: (id: string) => views.get(id)?.frameRect() ?? null,
    getDimensions: (id: string) => {
      const d = views.get(id)?.dimensions();
      return d ? { w: d.w, h: d.h } : null;
    },
    pixelFormat: (id: string) => views.get(id)?.pixelFormat() ?? "bgra",
    hitTest: (id: string, x: number, y: number) => views.get(id)?.hitTest(x, y) ?? false,
    status: (id: string) => views.get(id)?.status() ?? "failed",
    crashCount: (id: string) => views.get(id)?.crashCount() ?? 0,
    recover: (id: string) => { views.get(id)?.recover(); },
    setCrashPolicy: (id: string, n: number) => { views.get(id)?.setCrashPolicy(n); },

    forBackend: (b: WebUiBackend) => createWebUiHost({ backend: b })?.api ?? null,
  };

  return {
    api,
    available: true,
    backend,
    dispose: () => {
      clearInterval(timer);
      views.forEach((v) => v.destroy());
      views.clear();
      evalPending.forEach((p) => p.reject(new Error("host disposed")));
      evalPending.clear();
      webUiGlobalShutdown(backend);
      hosts.delete(backend);
    },
  };
}
