// ============================================================================
// create-web-ui.ts — createWebUi() renderer module
//
// The heavyweight browser UI tier: mounts real web-engine views (CEF/WPE
// via downdraft.webui) as screen-space panels composited by PanelBlitPass,
// with pointer/wheel/key routing at UI priority — the same seam html-ui's
// Blitz panels use. Blitz stays canonical for lightweight UI; this module
// exists for pages that need a real DOM/JS/web-API surface.
//
// Absent a backend (no cdylib staged, DD_WEBUI_BACKEND=none, or a platform
// without a backend), mount() returns null and the module stays a no-op —
// apps can gate on ui.available / ui.backend at build time.
// ============================================================================

import { downdraft } from "@downdraft/engine/app/main";
import { resolveWebUiBackend } from "@downdraft/engine/libraries/webui";
import type {
    WebUiBackend,
    WebUiColorScheme,
    WebUiHostBridge,
    WebUiViewStatus,
} from "@downdraft/engine/libraries/webui/types";
import type { RendererModule, RendererModuleContext, ScreenUiCompositor } from "@downdraft/engine/module/renderer-module";
import { PanelBlitPass, type CompositePanel } from "@downdraft/engine/modules/html-ui";
import { createLogger } from "@downdraft/engine/util/logger";
import { WebUiTextureSource } from "./texture-source";

const log = createLogger("info");

// ── Public surface ──

export interface WebUiNavState {
  url: string;
  canBack: boolean;
  canFwd: boolean;
  loading?: boolean;
}

export interface WebUiPanelSpec {
  /** View id — auto-generated when omitted. */
  id?: string;
  /** Screen-space rect in buffer px — the same input space
   *  NativeWindow.mapX/Y emits (divide by surface zoom for logical size). */
  rect: { x: number; y: number; w: number; h: number };
  url?: string;
  html?: string;
  /** Raster scale (physical px per CSS px). Default: surface scaleFactor. */
  scale?: number;
  /** Forward input to the page. Default true. */
  interactive?: boolean;
  /** Transparent page background. Default false — browser panels render an
   *  opaque browser-style document background unless overlay compositing is
   *  explicitly requested. */
  transparent?: boolean;
  /** Repaint-rate hint in Hz. Default: createWebUi's frameRate, which in
   *  turn follows the host display refresh rate (60 when unknown). */
  frameRate?: number;
  /** Per-panel prefers-color-scheme override. Default: module setting. */
  colorScheme?: WebUiColorScheme;
  /** Compositor draw order — higher renders later. Default 0. */
  order?: number;
  maxCrashRetries?: number;
  onMessage?: (payload: unknown) => void;
  onConsole?: (level: number, text: string) => void;
  onStatus?: (status: WebUiViewStatus) => void;
  onNav?: (nav: WebUiNavState) => void;
}

export interface WebUiViewHandle {
  readonly id: string;
  readonly rect: { x: number; y: number; w: number; h: number };
  readonly status: WebUiViewStatus;
  /** Latest renderer-initiated navigation state reported by the browser. */
  readonly nav: WebUiNavState;
  /** Subscribe to navigation state changes. The callback fires immediately
   *  with the latest state when one is already known. */
  onNav(cb: (nav: WebUiNavState) => void): () => void;
  eval(js: string): Promise<unknown>;
  postMessage(payload: unknown): void;
  loadURL(url: string): Promise<void>;
  setContent(html: string): Promise<void>;
  navigate(op: "back" | "forward" | "reload" | "stop"): void;
  setZoom(factor: number): void;
  /** Move/resize the screen-space rect (buffer px); the view rasters at
   *  the rect size (CSS size × scale internally). */
  setRect(rect: { x: number; y: number; w: number; h: number }): void;
  setInteractive(on: boolean): void;
  destroy(): Promise<void>;
}

export interface WebUiContext {
  /** Mount a screen-space browser panel. Null when no backend is staged. */
  mount(spec: WebUiPanelSpec): Promise<WebUiViewHandle | null>;
  /** Resolved backend ("cef" | "wpe"), or null when the tier is unavailable. */
  readonly backend: WebUiBackend | null;
  readonly available: boolean;
  /** True when a pointer position is over an interactive panel. */
  isPointerOverUI(x?: number, y?: number): boolean;
  /** Module-wide prefers-color-scheme mode. Panels without a per-panel
   *  override are re-emulated when this changes; "system" follows the host
   *  window theme where the platform reports it. */
  setColorScheme(scheme: WebUiColorScheme): void;
  readonly colorScheme: WebUiColorScheme;
}

export interface WebUiOptions {
  name?: string;
  /** Backend override — the first precedence slot before env/config/flag/
   *  platform default. "none" disables the tier explicitly. */
  backend?: WebUiBackend | "auto" | "none";
  /** Compositor draw order for all webui panels — html-ui composites at 0,
   *  so embeds that must paint above Blitz chrome should pass > 0. */
  compositorOrder?: number;
  /** Module-wide prefers-color-scheme propagation. Default "system". */
  colorScheme?: WebUiColorScheme;
  /** Repaint-rate hint for mounted views. Default follows the host display
   *  refresh rate (falling back to 60Hz when the platform cannot report it). */
  frameRate?: number;
  build(ui: WebUiContext): void;
}

// ── Module ──

interface PanelState {
  spec: Required<Pick<WebUiPanelSpec, "interactive">> & WebUiPanelSpec;
  id: string;
  /** Raster scale (physical px per CSS px) captured at mount. */
  scale: number;
  src: WebUiTextureSource;
  comp: CompositePanel;
  unsubs: Array<() => void>;
  cursor: string;
  nav: WebUiNavState;
  navCbs: Set<(nav: WebUiNavState) => void>;
}

let viewSeq = 0;

export function createWebUi(options: WebUiOptions): RendererModule {
  let panels: PanelState[] = [];
  let bridge: WebUiHostBridge | null = null;
  let blit: PanelBlitPass | null = null;
  let unregCompositor: (() => void) | null = null;
  let unsubs: Array<() => void> = [];
  let pointerDownOn: string | null = null;
  let pointerHoverPanel: string | null = null;
  let navMousePanel: string | null = null;
  let focusedPanel: string | null = null;

  return {
    name: options.name ?? "webui",
    version: "0.1.0",

    register(ctx: RendererModuleContext): void {
      const device = ctx.getDevice();
      const format = ctx.getFormat();
      const surface = ctx.getSurface();
      /** Damage-gate state for the module compositor. Browser pixels are
       *  pulled in beforeFrame even on skipped ticks; a successful pull (or a
       *  panel lifecycle/rect mutation) exactly represents output damage, so
       *  an idle static tier must not keep the renderer hot. */
      let frameDirty = false;
      const markDirty = () => {
        frameDirty = true;
        ctx.requestFrame();
      };
      // surface.scaleFactor is a () => number accessor, not a field — and a
      // non-finite/garbage scale crashes backends that assert its range.
      const dpr = () => {
        const sf = (surface as { scaleFactor?: number | (() => number) }).scaleFactor;
        const v = typeof sf === "function" ? sf() : sf;
        return typeof v === "number" && isFinite(v) && v > 0.05 && v <= 5 ? v : 1;
      };

      // ── Display/browser behavior defaults ──
      const displayFrameRate = () => {
        if (options.frameRate !== undefined) return Math.max(1, Math.min(240, Math.round(options.frameRate)));
        const rr = (globalThis as {
          __nativeWindow?: { getDisplayInfo?: () => { refreshRate?: number } };
        }).__nativeWindow?.getDisplayInfo?.().refreshRate;
        return typeof rr === "number" && isFinite(rr) && rr > 1
          ? Math.max(24, Math.min(240, Math.round(rr)))
          : 60;
      };
      let moduleColorScheme: WebUiColorScheme = options.colorScheme ?? "system";
      const resolveColorScheme = (mode: WebUiColorScheme): WebUiColorScheme => {
        if (mode !== "system") return mode;
        const theme = downdraft.getTheme?.();
        return theme === "dark" || theme === "light" ? theme : "system";
      };
      const applyColorScheme = (p: PanelState) => {
        bridge?.setColorScheme(p.id, resolveColorScheme(p.spec.colorScheme ?? moduleColorScheme));
      };
      const applyColorSchemes = () => panels.forEach(applyColorScheme);
      const offTheme = downdraft.onThemeChanged?.(() => applyColorSchemes());
      if (offTheme) unsubs.push(offTheme);

      // The browser reports CSS cursor names but cannot move the embedding
      // window's OS cursor itself. Apply them only while the pointer is over
      // the originating panel; leaving every panel restores the default.
      let nativeCursor = "default";
      const setNativeCursor = (cursor: string) => {
        const next = cursor || "default";
        if (next === nativeCursor) return;
        nativeCursor = next;
        const s = surface as { setCursor?: (cursor: string) => boolean | void };
        if (typeof s.setCursor === "function") {
          s.setCursor(next);
          return;
        }
        (globalThis as {
          __nativeWindow?: { setCursor?: (cursor: string) => boolean | void };
        }).__nativeWindow?.setCursor?.(next);
      };
      const syncCursor = (target: PanelState | null) => {
        setNativeCursor(target?.cursor ?? "default");
      };

      // ── Bridge: explicit backend → forBackend sibling; else host default ──
      const hostBridge = (downdraft as { webui?: WebUiHostBridge }).webui;
      const want = resolveWebUiBackend(options.backend);
      if (want && hostBridge) {
        bridge = hostBridge.backend === want
          ? hostBridge
          : hostBridge.forBackend?.(want) ?? null;
      }
      if (!bridge) {
        if (want) {
          const hint = want === "cef" ? "install @downdraft/webui-cef or " : "";
          log.warn("webui", `backend "${want}" unavailable — webui panels disabled (${hint}stage libdowndraft_webui_${want})`);
        }
      }

      // ── Input routing at UI priority (-10, same as html-ui) ──
      // Panel rects and bus coordinates are buffer px (the input space
      // NativeWindow.mapX/Y emits); the ABI wants CSS px and multiplies by
      // scale itself, so local() divides — at scaleFactor ≠ 1 they diverge.
      const local = (p: PanelState, e: { clientX: number; clientY: number }) => ({
        x: (e.clientX - p.comp.rect.x) / p.scale, y: (e.clientY - p.comp.rect.y) / p.scale,
      });
      const panelAt = (x: number, y: number): PanelState | null => {
        // Topmost first — later panels paint over earlier ones.
        for (let i = panels.length - 1; i >= 0; i--) {
          const p = panels[i];
          if (!p.spec.interactive) continue;
          const r = p.comp.rect;
          if (x < r.x || y < r.y || x >= r.x + r.w || y >= r.y + r.h) continue;
          // Inside the rect — ask the backend whether the pixel is opaque.
          // Until the first frame lands there is nothing to test — fall back
          // to rect-hit so input still works during initial load.
          if (!p.src.hasFrame || bridge!.hitTest(p.id, x - r.x, y - r.y)) return p;
        }
        return null;
      };
      const btn = (b: number): "left" | "middle" | "right" =>
        b === 2 ? "right" : b === 1 ? "middle" : "left";
      const modsOf = (e: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }) => {
        const m: string[] = [];
        if (e.shiftKey) m.push("shift");
        if (e.ctrlKey) m.push("ctrl");
        if (e.altKey) m.push("alt");
        if (e.metaKey) m.push("meta");
        return m;
      };
      const send = (id: string, ev: Parameters<WebUiHostBridge["sendInputEvent"]>[1]) => {
        pixelPollFastUntil = performance.now() + 500;
        bridge?.sendInputEvent(id, { ...ev });
      };

      const syncHover = (target: PanelState | null, e: { clientX: number; clientY: number; shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }) => {
        const nextId = target?.id ?? null;
        if (pointerHoverPanel !== nextId) {
          const prev = pointerHoverPanel ? panels.find((p) => p.id === pointerHoverPanel) : null;
          if (prev) {
            const c = local(prev, e);
            send(prev.id, { type: "mouseLeave", x: c.x, y: c.y, modifiers: modsOf(e) });
          }
          pointerHoverPanel = nextId;
        }
        syncCursor(target);
      };

      const bus = ctx.getInputBus();
      unsubs.push(
        bus.onPointerMove((e, _ctrl) => {
          const target = panels.find((p) => p.id === pointerDownOn) ?? panelAt(e.clientX, e.clientY);
          syncHover(target, e);
          if (target) {
            const c = local(target, e);
            send(target.id, { type: "mouseMove", x: c.x, y: c.y, modifiers: modsOf(e) });
          }
        }, -10),
        bus.onPointerDown((e, ctrl) => {
          const p = panelAt(e.clientX, e.clientY);
          // DOM/auxiliary button numbering: 3=X1/back, 4=X2/forward. Real
          // browsers treat these as navigation chords rather than page mouse
          // buttons; CEF has no X1/X2 MouseButtonType, so route them to the
          // view's history here.
          if (e.button === 3 || e.button === 4) {
            navMousePanel = null;
            if (p) {
              ctrl.stopPropagation();
              navMousePanel = p.id;
              bridge?.navigate(p.id, e.button === 3 ? "back" : "forward");
            }
            return;
          }
          if (!p) {
            if (focusedPanel) { bridge?.setFocus(focusedPanel, false); focusedPanel = null; }
            return;
          }
          const c = local(p, e);
          log.debug("webui", `pointerdown hit ${p.id} @(${e.clientX},${e.clientY}) → local(${c.x.toFixed(1)},${c.y.toFixed(1)})`);
          ctrl.stopPropagation();
          pointerDownOn = p.id;
          focusedPanel = p.id;
          syncHover(p, e);
          bridge?.setFocus(p.id, true);
          send(p.id, { type: "mouseDown", x: c.x, y: c.y, button: btn(e.button), modifiers: modsOf(e) });
        }, -10),
        bus.onPointerUp((e, ctrl) => {
          // The releasing half of a consumed back/forward press must not
          // leak through as a left/right click or app canvas input.
          if (navMousePanel) {
            ctrl.stopPropagation();
            navMousePanel = null;
            return;
          }
          if (e.button === 3 || e.button === 4) return;
          const downOn = pointerDownOn ? panels.find((p) => p.id === pointerDownOn) : null;
          pointerDownOn = null;
          const p = downOn ?? panelAt(e.clientX, e.clientY);
          if (!p) return;
          ctrl.stopPropagation();
          const c = local(p, e);
          send(p.id, { type: "mouseUp", x: c.x, y: c.y, button: btn(e.button), modifiers: modsOf(e) });
          // A released capture outside the panel ends the browser hover too;
          // without the explicit leave Chromium retains stale hover/cursor
          // state at the panel edge.
          const over = panelAt(e.clientX, e.clientY);
          syncHover(over, e);
        }, -10),
        bus.onWheel((e, ctrl) => {
          const p = panelAt(e.clientX, e.clientY);
          if (!p) return;
          ctrl.stopPropagation();
          const c = local(p, e);
          send(p.id, { type: "mouseWheel", x: c.x, y: c.y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modsOf(e) });
        }, -10),
        bus.onKeyDown((e, ctrl) => {
          const p = focusedPanel ? panels.find((q) => q.id === focusedPanel) : null;
          if (!p) return;
          // Real browsers want every key while focused — unlike Blitz's
          // editing-gate, a focused web panel owns the keyboard.
          ctrl.stopPropagation();
          if ((e.altKey && e.key === "ArrowLeft") || e.key === "BrowserBack") {
            bridge?.navigate(p.id, "back");
            return;
          }
          if ((e.altKey && e.key === "ArrowRight") || e.key === "BrowserForward") {
            bridge?.navigate(p.id, "forward");
            return;
          }
          send(p.id, { type: "keyDown", x: 0, y: 0, key: e.key, code: e.code, text: e.key.length === 1 ? e.key : undefined, repeat: e.repeat, modifiers: modsOf(e) });
        }, -10),
        bus.onKeyUp((e, ctrl) => {
          const p = focusedPanel ? panels.find((q) => q.id === focusedPanel) : null;
          if (!p) return;
          ctrl.stopPropagation();
          send(p.id, { type: "keyUp", x: 0, y: 0, key: e.key, code: e.code, modifiers: modsOf(e) });
        }, -10),
      );

      // ── Compositor: one ScreenUiCompositor for all webui panels ──
      const compositor: ScreenUiCompositor = {
        order: options.compositorOrder ?? 0,
        hasContent: () => panels.length > 0,
        takeDirty: () => {
          const d = frameDirty;
          frameDirty = false;
          return d;
        },
        render: (pass, surfaceW, surfaceH) => {
          if (!blit || panels.length === 0) return;
          // comp rects live in the input space (backing-buffer px — what
          // NativeWindow.mapX/Y emits). The compositor contract passes the
          // surface size in that same space, so sx/sy are 1 — the mapping
          // is kept so a caller that hands CSS-px dims (clientWidth) still
          // draws correctly instead of bleeding zoom× off the right/bottom.
          const sx = surface.width > 0 ? surfaceW / surface.width : 1;
          const sy = surface.height > 0 ? surfaceH / surface.height : 1;
          blit.render(pass, panels.map((p) => ({
            ...p.comp,
            rect: { x: p.comp.rect.x * sx, y: p.comp.rect.y * sy, w: p.comp.rect.w * sx, h: p.comp.rect.h * sy },
          })), surfaceW, surfaceH);
        },
      };
      unregCompositor = ctx.registerUiCompositor?.(compositor) ?? null;

      const rebuildBindGroup = (p: PanelState) => {
        if (!blit) return;
        p.comp.bindGroup = blit.createBindGroup(p.src.getTexture(), p.comp.ubo, p.src.srgbFormat);
      };

      // ── Frame pull: upload dirty frames every frame. Browser painting is
      // asynchronous and has no host→renderer invalidation callback, so while
      // a panel exists poll it independently of the damage loop: fast after
      // input/recent pixels, then back off for static pages. Polling discovers
      // damage without forcing unrelated GPU presents at display rate. ──
      let pixelPollTimer: ReturnType<typeof setTimeout> | null = null;
      let pixelPollFastUntil = 0;
      const pullPanels = () => {
        if (!bridge) return;
        const b = bridge;
        let changed = false;
        panels.forEach((p) => {
          try {
            // 2 = texture recreated on resize — the bind group holds the
            // old texture and must be rebuilt.
            const updated = p.src.update(b);
            if (updated !== 0) {
              frameDirty = true;
              changed = true;
            }
            if (updated === 2) rebuildBindGroup(p);
          } catch (err) {
            log.warn("webui", `frame pull failed for "${p.id}": ${(err as Error).message}`);
          }
        });
        if (changed) {
          pixelPollFastUntil = performance.now() + 1000;
          ctx.requestFrame();
        }
      };
      const pollPixels = () => {
        pixelPollTimer = null;
        if (!bridge || panels.length === 0) return;
        pullPanels();
        const fast = performance.now() < pixelPollFastUntil;
        pixelPollTimer = setTimeout(pollPixels, fast ? 8 : 250);
      };
      const syncPixelPolling = () => {
        if (bridge && panels.length > 0) {
          if (pixelPollTimer === null) {
            pixelPollFastUntil = performance.now() + 1000;
            pixelPollTimer = setTimeout(pollPixels, 0);
          }
        } else if (pixelPollTimer !== null) {
          clearTimeout(pixelPollTimer);
          pixelPollTimer = null;
        }
      };
      unsubs.push(ctx.onFrame("beforeFrame", pullPanels));

      // ── mount() ──
      const mount = async (spec: WebUiPanelSpec): Promise<WebUiViewHandle | null> => {
        if (!bridge) return null;
        if (!blit) blit = new PanelBlitPass(device, format);
        const id = spec.id ?? `webui-${++viewSeq}`;
        const scale = spec.scale ?? dpr();
        const ok = await bridge.createView({
          id,
          // CSS px — the backend rasters at dims × scale = rect size.
          width: Math.round(spec.rect.w / scale),
          height: Math.round(spec.rect.h / scale),
          scale,
          url: spec.url,
          html: spec.html,
          interactive: spec.interactive ?? true,
          transparent: spec.transparent ?? false,
          frameRate: spec.frameRate ?? displayFrameRate(),
          colorScheme: resolveColorScheme(spec.colorScheme ?? moduleColorScheme),
          maxCrashRetries: spec.maxCrashRetries,
        });
        if (!ok) return null;

        // Physical dims come from the backend (CSS size × scale = rect size).
        const dims = bridge.getDimensions(id)
          ?? { w: Math.max(1, Math.round(spec.rect.w)), h: Math.max(1, Math.round(spec.rect.h)) };
        const src = new WebUiTextureSource(device, id, dims.w, dims.h, bridge.pixelFormat(id));
        const ubo = blit.createUbo();
        const comp: CompositePanel = {
          ubo,
          bindGroup: blit.createBindGroup(src.getTexture(), ubo, src.srgbFormat),
          rect: { ...spec.rect },
          srgbView: true,
        };
        const unsubs: Array<() => void> = [];
        const state: PanelState = {
          spec: { interactive: true, ...spec },
          id,
          scale,
          src,
          comp,
          unsubs,
          cursor: "default",
          nav: { url: spec.url ?? "", canBack: false, canFwd: false },
          navCbs: new Set(),
        };
        if (spec.onMessage) unsubs.push(bridge.onMessage(id, spec.onMessage));
        if (spec.onConsole) unsubs.push(bridge.onConsole(id, spec.onConsole));
        if (spec.onStatus) unsubs.push(bridge.onStatus(id, spec.onStatus));
        unsubs.push(bridge.onCursor(id, (cursor) => {
          state.cursor = cursor || "default";
          if (pointerHoverPanel === id || pointerDownOn === id) syncCursor(state);
        }));
        unsubs.push(bridge.onNav(id, (nav) => {
          state.nav = { ...nav };
          spec.onNav?.(state.nav);
          state.navCbs.forEach((cb) => cb(state.nav));
        }));
        applyColorScheme(state);

        const handle: WebUiViewHandle = {
          id,
          get rect() { return comp.rect; },
          get status() { return bridge?.status(id) ?? "failed"; },
          get nav() { return state.nav; },
          onNav: (cb) => {
            state.navCbs.add(cb);
            cb(state.nav);
            return () => state.navCbs.delete(cb);
          },
          eval: (js) => bridge!.eval(id, js),
          postMessage: (payload) => bridge?.postMessage(id, payload),
          loadURL: (url) => bridge!.loadURL(id, url),
          setContent: (html) => bridge!.setContent(id, html),
          navigate: (op) => bridge?.navigate(id, op),
          setZoom: (f) => bridge?.setZoom(id, f),
          setRect: (rect) => {
            const cur = comp.rect;
            if (cur.x === rect.x && cur.y === rect.y && cur.w === rect.w && cur.h === rect.h) return;
            // Position moves are compositor-only — the browser raster size is
            // unchanged, so don't pay a backend relayout/raster for every
            // pan/zoom frame. Resize only when the rounded CSS size changes.
            const cssW = Math.round(rect.w / scale), cssH = Math.round(rect.h / scale);
            const resized = cssW !== Math.round(cur.w / scale) || cssH !== Math.round(cur.h / scale);
            comp.rect = { ...rect };
            if (resized) bridge?.resize(id, cssW, cssH, scale);
            markDirty();
          },
          setInteractive: (on) => {
            state.spec.interactive = on;
            bridge?.setInteractive(id, on);
          },
          destroy: async () => {
            unsubs.forEach((u) => u());
            panels = panels.filter((q) => q !== state);
            syncPixelPolling();
            if (focusedPanel === id) focusedPanel = null;
            if (pointerDownOn === id) pointerDownOn = null;
            if (navMousePanel === id) navMousePanel = null;
            if (pointerHoverPanel === id) {
              pointerHoverPanel = null;
              setNativeCursor("default");
            }
            src.destroy();
            markDirty();
            await bridge?.destroyView(id);
          },
        };
        panels.push(state);
        panels.sort((a, b) => (a.spec.order ?? 0) - (b.spec.order ?? 0));
        syncPixelPolling();
        markDirty();
        return handle;
      };

      const ui: WebUiContext = {
        mount,
        get backend() { return bridge?.backend ?? null; },
        get available() { return bridge !== null; },
        isPointerOverUI: (x, y) => {
          if (x === undefined || y === undefined) return panels.some((p) => p.spec.interactive);
          return panelAt(x, y) !== null;
        },
        setColorScheme: (scheme) => {
          moduleColorScheme = scheme;
          applyColorSchemes();
        },
        get colorScheme() { return moduleColorScheme; },
      };

      options.build(ui);

      ctx.onDispose(() => {
        unsubs.forEach((u) => u());
        unsubs = [];
        unregCompositor?.();
        unregCompositor = null;
        panels.forEach((p) => { p.unsubs.forEach((u) => u()); p.src.destroy(); });
        panels = [];
        pointerHoverPanel = null;
        pointerDownOn = null;
        navMousePanel = null;
        focusedPanel = null;
        setNativeCursor("default");
        if (pixelPollTimer !== null) {
          clearTimeout(pixelPollTimer);
          pixelPollTimer = null;
        }
        blit = null;
        bridge = null;
      });
    },
  };
}
