// ============================================================================
// LibraryHostImpl — wires EngineLibrary descriptors
//
// Created by startApp() (renderer side) and the sim worker (sim side).
// Manages SAB allocation, sim system lifecycle, renderer pass lifecycle,
// and DI token registration.
//
// In DOWNDRAFT_STRICT_DIAGNOSTICS mode, validates the library dependency graph
// (provides/requires) and warns about potential leaks (library provides
// resources or allocates SAB channels but has no dispose hook).
// ============================================================================

import type { ResourceToken } from "../ecs/resource";
import { assertNoDuplicate, isStrict, warnLeak } from "../module/diagnostics";
import { createLogger } from "../util/logger";
import type {
    EngineLibrary,
    LibraryEntry,
    LibraryHost,
    LibraryRendererCreateContext,
    LibraryRendererDrawContext,
    LibraryRendererInitContext,
    LibrarySimContext,
    LibrarySimTickContext,
    LibraryTickPhase
} from "./library";

const log = createLogger();

interface ActiveLibrary<C = unknown> {
  lib: EngineLibrary<C>;
  config: C;
  simSystem: unknown;
  rendererInstance: unknown;
  /** Token keys provided on the sim side (cleanup + leak detection). */
  simProvidedKeys: Set<string>;
  /** Token keys provided on the renderer side (cleanup + leak detection). */
  rendererProvidedKeys: Set<string>;
  /** SAB channel names this library allocated (for leak detection). */
  sabChannelNames: Set<string>;
  /** Whether this library registered a sim dispose hook. */
  hasSimDispose: boolean;
  /** Whether this library registered a renderer dispose hook. */
  hasRendererDispose: boolean;
}

export class LibraryHostImpl implements LibraryHost {
  private libraries: ActiveLibrary[] = [];
  private buffers: Record<string, SharedArrayBuffer> = {};
  private byPhase: Record<LibraryTickPhase, ActiveLibrary[]> = {
    "pre-physics": [],
    "physics": [],
    "post-physics": [],
    "terrain": [],
    "buffer-write": [],
  };
  /** Token keys → provider library name (for DI validation). */
  private providers: Map<string, string> = new Map();

  constructor(entries: LibraryEntry[]) {
    entries.forEach((entry) => {
      const lib = Array.isArray(entry) ? entry[0] : entry;
      const config = (Array.isArray(entry) ? entry[1] : lib.defaultConfig) as unknown;
      this.libraries.push({
        lib,
        config,
        simSystem: null,
        rendererInstance: null,
        simProvidedKeys: new Set(),
        rendererProvidedKeys: new Set(),
        sabChannelNames: new Set(),
        hasSimDispose: false,
        hasRendererDispose: false,
      });
    });
  }

  allocateBuffers(): Record<string, SharedArrayBuffer> {
    this.libraries.forEach((active) => {
      const channels = active.lib.sabChannels ?? [];
      for (let _i = 0, _it = channels, _n = _it.length; _i < _n; _i++) { const ch = _it[_i];
        if (this.buffers[ch.name]) {
          const msg = `SAB channel "${ch.name}" declared by library "${active.lib.name}" is already allocated — duplicate channel names across libraries are not allowed`;
          if (isStrict()) throw new Error(msg);
          log.warn("library-host", msg);
          continue;
        }
        this.buffers[ch.name] = new SharedArrayBuffer(ch.size);
        active.sabChannelNames.add(ch.name);
      }
    });
    return this.buffers;
  }

  /**
   * Validate the library dependency graph: check for duplicate provides
   * and missing requires providers. Called automatically in STRICT mode
   * during initSim/initRenderer. Can be called manually before init.
   */
  validateGraph(): void {
    if (!isStrict()) return;
    const allProviders = new Map<string, string>();
    this.libraries.forEach((active) => {
      (active.lib.provides ?? []).forEach((token) => {
        if (allProviders.has(token.key)) {
          throw new Error(
            `Library "${active.lib.name}" provides "${token.key}" but it is already provided by "${allProviders.get(token.key)}". ` +
              `Duplicate provides are not allowed.`,
          );
        }
        allProviders.set(token.key, active.lib.name);
      });
    });
    // Missing `requires` only warns: the library DI graph is OPEN — tokens can
    // be satisfied by app modules or other external providers the host can't
    // enumerate (unlike ModuleHost's closed module graph, which hard-fails).
    // A truly missing provider still throws at `inject()` call time.
    this.libraries.forEach((active) => {
      if (!active.lib.requires) return;
      active.lib.requires.forEach((token) => {
        if (!allProviders.has(token.key) && !this.providers.has(token.key)) {
          log.warn(
            "library-host",
            `Library "${active.lib.name}" requires "${token.key}" which no library provides — it must be provided by an app module or external provider, or inject() will throw.`,
          );
        }
      });
    });
  }

  initSim(ctx: LibrarySimContext): void {
    this.validateGraph();
    for (let _i = 0, _it = this.libraries, _n = _it.length; _i < _n; _i++) { const active = _it[_i];
      if (!active.lib.sim) continue;
      const libCtx: LibrarySimContext = {
        buffers: this.buffers,
        provide: (token: ResourceToken<unknown>, value: unknown) => {
          if (isStrict()) {
            assertNoDuplicate(this.providers, token, active.lib.name);
          }
          this.providers.set(token.key, active.lib.name);
          active.simProvidedKeys.add(token.key);
          // Delegate to the host's provide if available (for ModuleHost integration)
          ctx.provide(token, value);
        },
        inject: ctx.inject,
        injectOptional: ctx.injectOptional,
        rng: ctx.rng,
      };
      const created = active.lib.sim.create(active.config, libCtx);
      if (typeof (created as PromiseLike<unknown> | null)?.then === "function") {
        // Async create (e.g. WASM init) — store the resolved instance so
        // tick()/dispose() receive the system, not a Promise. Ticks while
        // the promise is pending are skipped (simSystem stays null).
        active.simSystem = null;
        (created as Promise<unknown>).then(
          (resolved) => { active.simSystem = resolved; },
          (err) => { log.error("library-host", `async sim.create for "${active.lib.name}" failed: ${err}`); },
        );
      } else {
        active.simSystem = created;
      }
      active.hasSimDispose = !!active.lib.sim.dispose;
      const phase = active.lib.tickPhase ?? "post-physics";
      this.byPhase[phase].push(active);
    }
  }

  initSimWithExistingBuffers(
    buffers: Record<string, SharedArrayBuffer>,
    ctx: Omit<LibrarySimContext, "buffers">,
  ): void {
    // Reuse pre-allocated SABs (e.g. from the renderer side) instead of allocating new ones.
    this.buffers = buffers;
    // Record SAB channel names for leak detection.
    this.libraries.forEach((active) => {
      const channels = active.lib.sabChannels ?? [];
      channels.forEach((ch) => {
        if (buffers[ch.name]) {
          active.sabChannelNames.add(ch.name);
        }
      });
    });
    this.initSim({ buffers: this.buffers, ...ctx });
  }

  tickPhase(phase: LibraryTickPhase, tickCtx: LibrarySimTickContext): void {
    const libs = this.byPhase[phase];
    libs.forEach((active) => {
      if (active.lib.sim?.tick && active.simSystem !== null) {
        active.lib.sim.tick(active.simSystem, tickCtx);
      }
    });
  }

  /**
   * Call `renderer.create` for libraries that define it. Runs early, before
   * the WebGPU device is acquired. The returned instance is stored and later
   * passed to `renderer.init` (if defined) as the first arg, so a library
   * can use `create` to build a host and `init` to wire GPU passes onto it.
   */
  createRenderer(ctx: LibraryRendererCreateContext): void {
    this.validateGraph();
    for (let _i = 0, _it = this.libraries, _n = _it.length; _i < _n; _i++) { const active = _it[_i];
      if (!active.lib.renderer?.create) continue;
      const cctx: LibraryRendererCreateContext = {
        provide: (token: ResourceToken<unknown>, value: unknown) => {
          if (isStrict()) {
            assertNoDuplicate(this.providers, token, active.lib.name);
          }
          this.providers.set(token.key, active.lib.name);
          active.rendererProvidedKeys.add(token.key);
          ctx.provide(token, value);
        },
        inject: ctx.inject,
        injectOptional: ctx.injectOptional,
      };
      active.rendererInstance = active.lib.renderer.create(active.config, cctx);
      // `create`-only libraries (no init/draw) still get dispose + leak detection.
      active.hasRendererDispose = !!active.lib.renderer.dispose;
    }
  }

  initRenderer(ctx: LibraryRendererInitContext): void {
    this.validateGraph();
    for (let _i = 0, _it = this.libraries, _n = _it.length; _i < _n; _i++) { const active = _it[_i];
      if (!active.lib.renderer?.init) continue;
      const rctx: LibraryRendererInitContext = {
        device: ctx.device,
        format: ctx.format,
        provide: (token: ResourceToken<unknown>, value: unknown) => {
          if (isStrict()) {
            assertNoDuplicate(this.providers, token, active.lib.name);
          }
          this.providers.set(token.key, active.lib.name);
          active.rendererProvidedKeys.add(token.key);
          ctx.provide(token, value);
        },
        inject: ctx.inject,
        injectOptional: ctx.injectOptional,
      };
      // If `create` ran and returned an instance, keep it unless `init`
      // returns a new one. A library that defines both `create` and `init`
      // can access its `create`-built host via DI (`ctx.inject` — `create`
      // provided it) and wire GPU passes onto it inside `init`.
      // Backwards-compatible: libraries without `create` get `init`'s return.
      const created = active.rendererInstance;
      const inst = active.lib.renderer.init(active.config, rctx);
      active.rendererInstance = inst ?? created;
      active.hasRendererDispose = !!active.lib.renderer.dispose;
    }
  }

  setRendererBuffers(
    buffers: Record<string, SharedArrayBuffer>,
    ctx?: { provide<T>(token: ResourceToken<T>, value: T): void },
  ): void {
    this.libraries.forEach((active) => {
      if (!active.lib.renderer?.setBuffers) return;
      // rendererInstance may be null — libraries whose `init` returned null
      // (non-GPU participants, e.g. water's buffer reader) still get their
      // SABs and can provide resources into the DI graph.
      active.lib.renderer.setBuffers(active.rendererInstance, buffers, {
        provide: (token: ResourceToken<unknown>, value: unknown) => {
          if (isStrict()) {
            assertNoDuplicate(this.providers, token, active.lib.name);
          }
          this.providers.set(token.key, active.lib.name);
          active.rendererProvidedKeys.add(token.key);
          ctx?.provide(token, value);
        },
      });
    });
  }

  drawRenderer(ctx: LibraryRendererDrawContext): void {
    this.libraries.forEach((active) => {
      if (active.lib.renderer?.draw && active.rendererInstance !== null) {
        active.lib.renderer.draw(active.rendererInstance, ctx);
      }
    });
  }

  disposeSim(): void {
    this.libraries.forEach((active) => {
      // Leak detection: warn if library provided resources or allocated SAB
      // channels but has no sim dispose hook.
      if (isStrict()) {
        warnLeak(active.lib.name, {
          providedCount: active.simProvidedKeys.size,
          sabCount: active.sabChannelNames.size,
          disposeFnCount: active.hasSimDispose ? 1 : 0,
        });
      }
      if (active.lib.sim?.dispose && active.simSystem !== null) {
        try { active.lib.sim.dispose(active.simSystem); } catch { /* ignore */ }
      }
      active.simSystem = null;
      // Clean up sim-side provided tokens only — renderer-side providers
      // belong to the renderer lifecycle and are cleaned by disposeRenderer().
      for (const key of active.simProvidedKeys.values()) {
        this.providers.delete(key);
      }
      active.simProvidedKeys.clear();
    });
    // Clear tick-phase registrations so a subsequent initSim doesn't
    // double-register libraries and double-tick them.
    (Object.keys(this.byPhase) as LibraryTickPhase[]).forEach((phase) => {
      this.byPhase[phase].length = 0;
    });
  }

  disposeRenderer(): void {
    this.libraries.forEach((active) => {
      if (isStrict()) {
        warnLeak(active.lib.name, {
          providedCount: active.rendererProvidedKeys.size,
          sabCount: active.sabChannelNames.size,
          disposeFnCount: active.hasRendererDispose ? 1 : 0,
        });
      }
      if (active.lib.renderer?.dispose && active.rendererInstance !== null) {
        try { active.lib.renderer.dispose(active.rendererInstance); } catch { /* ignore */ }
      }
      active.rendererInstance = null;
      for (const key of active.rendererProvidedKeys.values()) {
        this.providers.delete(key);
      }
      active.rendererProvidedKeys.clear();
    });
  }
}
