// ============================================================================
// adapter-policy.ts — GPU adapter/backend policy resolution + crash recovery
//
// The "GPU settings" for an app, highest precedence first:
//
//   1. Spawn-time env vars — DOWNDRAFT_GPU (swiftshader|hardware|auto),
//      DOWNDRAFT_GPU_MODE (performance|stability), DOWNDRAFT_GPU_BACKEND
//      (vulkan|gl), DOWNDRAFT_GPU_FALLBACK (0|1), DOWNDRAFT_GPU_DENY
//      (comma-separated driver/name substrings).
//      Memory-footprint knobs (native side):
//      DOWNDRAFT_VULKAN_ICD — restrict the Vulkan loader's ICD set (Linux)
//      ("all" = disable the hardware filter; "nvidia,lvp" = named ICDs;
//      "a:b" = verbatim icd.json path list). DOWNDRAFT_GPU_MEMORY_HINTS
//      controls the wgpu device allocator: MemoryUsage is the default
//      (smaller GPU heap reservations); performance|perf opts back into
//      MemoryHints::Performance.
//   2. downdraft.config.json "gpu" block — the per-app settings file:
//        { "gpu": { "mode": "performance"|"stability",
//                   "adapter": "auto"|"hardware"|"software",
//                   "backend": "auto"|"vulkan"|"gl",
//                   "softwareFallback": true|false,
//                   "glFallback": true|false,
//                   "memoryHints": "memoryusage"|"performance",
//                   "deny": ["driver-substring", ...] } }
//      "mode" is the coarse app knob — a preset: "performance" (apps)
//      means hardware-only, never silently degrade; "stability" (desktop
//      apps) means the graceful chain vulkan → gl(virgl) → software.
//      The granular fields may be set beside it to override individual
//      pieces of the preset.
//      Resolved from DD_APP_DIR, else by walking up from cwd — apps set
//      it declaratively; standalone configs flow through `draft dev`.
//   3. Persisted engine state — <userData>/gpu/gpu-state.json. The boot
//      sentinel (below) latches `latchedAdapter: "software"` after repeated
//      hardware-boot deaths so crashy drivers stop being retried. The
//      latch self-heals (see "Latch recovery" below); deleting the file
//      or setting adapter:"hardware" also retries hardware immediately.
//
// Non-app apps — test-beds and bespoke createNativeHost callers with no
// downdraft.config.json — get the defaults wholesale: auto adapter with
// softwareFallback ON, so a crashy hardware driver degrades to the
// software adapter instead of killing the app.
//
// Crash recovery: adapter requests that die inside the driver (Venus and
// other virtualization layers abort() rather than return an error) kill the
// process before JS can retry — the ONLY fallback that works there is
// trying again next boot. planGpuBoot() therefore writes a sentinel file
// before every hardware attempt and removes it once a frame has been
// presented (or on clean exit). A stale sentinel on the next boot counts as
// a hardware-boot crash; after CRASH_LATCH_THRESHOLD it latches the app
// onto the software adapter.
//
// Latch recovery: a latched boot is NOT necessarily permanent — users fix
// drivers. Each latched boot may run a "probe" (requestAdapter + info
// query, the last safe interception point — requestDevice is where drivers
// abort). The probe unlatches when the adapter/driver identity differs
// from the stack recorded at latch time (driver updated/reinstalled), or
// when the probation window (LATCH_RETRY_BASE_MS, doubling on each failed
// retry up to LATCH_RETRY_MAX_MS) has elapsed. A probe-boot.pending
// sentinel guards the pathological case: a driver corrupted enough to die
// inside requestAdapter itself sets probeDead, after which latched boots
// skip the probe and only retry hardware blind on the probation schedule
// — so a poisoned stack can't turn the app into a crash-every-boot loop.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveNativeUserDataDir } from "../bridge/user-data-dir";

const log = createLogger("info");

// ── Types ──

/** Adapter selection mode. "auto" tries the real adapter first and may
 *  fall back to wgpu's software adapter (llvmpipe/lavapipe — the
 *  "swiftshader" path). "software" goes straight to the fallback adapter.
 *  "hardware" insists on the real adapter (no fallback). */
export type GpuAdapterMode = "auto" | "hardware" | "software";

/** Backend restrictor — maps onto wgpu_shim_create_instance_ex. */
export type GpuBackend = "auto" | "vulkan" | "gl" | "metal" | "dx12";

/** Graphics-mode preset — the "app settings" knob:
 *    performance — hardware adapter or nothing (apps): no fallback chain.
 *    stability   — degrade gracefully (desktop apps): try the primary
 *                  backend, then the GL backend (virgl), then software. */
export type GpuMode = "performance" | "stability";

/** wgpu device allocator mode. Canonical config spelling is lowercase
 *  "memoryusage"; the parser also accepts the legacy env aliases. */
export type GpuMemoryHints = "memoryusage" | "performance";

export interface GpuPolicy {
  adapter: GpuAdapterMode;
  backend: GpuBackend;
  /** wgpu device allocator mode — memoryusage unless overridden by config/env. */
  memoryHints: GpuMemoryHints;
  /** auto mode: retry on the software adapter when the hardware attempt
   *  fails, is denied, or crashed last boot. */
  softwareFallback: boolean;
  /** auto+backend:auto: after the primary hardware attempt fails or is
   *  denied, retry on the GLES backend (virgl/ANGLE) before dropping to
   *  the software adapter. Set by mode:"stability" or "glFallback":true. */
  glFallback: boolean;
  /** Extra denylist substrings (matched case-insensitively against the
   *  adapter's driver|name|backend). */
  deny: string[];
  /** The adapter mode came from an explicit env/config choice — the crash
   *  latch must not override a deliberate hardware/software request. */
  explicitAdapter: boolean;
  /** Human-readable resolution trail for boot logs. */
  source: string;
}

export interface GpuPolicyInput {
  /** Per-app id — resolves the userData dir for the persisted crash latch. */
  appId?: string;
  /** Dir containing downdraft.config.json. Defaults to DD_APP_DIR, then a
   *  cwd walk — non-app apps have no config and take the defaults. */
  appDir?: string;
}

// ── Adapter denylist ──
// Drivers that are known to abort() the process (rather than return an
// error) somewhere in request_device/swapchain setup on this stack — the
// check runs after adapter info is readable but BEFORE requestDevice, which
// is the only safe interception point.
//   venus     — Mesa's virtio-gpu Vulkan passthrough (aborts in vkCreateDevice)
//   gfxstream — Android Emulator's Vulkan forwarder (same failure class)
const BUILTIN_DENY = ["venus", "gfxstream"];

export interface AdapterIdentity {
  driver?: string;
  driverInfo?: string;
  name?: string;
  backend?: string;
  deviceType?: string;
  vendor?: number;
  device?: number;
}

/** Any field differing between two adapter identity snapshots means the
 *  driver stack changed (update, reinstall, different card). */
export function adapterIdentityChanged(
  a: AdapterIdentity | null | undefined,
  b: AdapterIdentity | null | undefined,
): boolean {
  if (!a || !b) return false;
  const fields: (keyof AdapterIdentity)[] =
    ["name", "driver", "driverInfo", "backend", "deviceType", "vendor", "device"];
  return fields.some((f) => a[f] !== b[f]);
}

/**
 * Why this adapter must not reach requestDevice, or null when it's allowed.
 * `extra` extends the built-in denylist (config "gpu.deny" /
 * DOWNDRAFT_GPU_DENY).
 */
export function denyReasonForAdapter(
  info: AdapterIdentity | null | undefined,
  extra: readonly string[] = [],
): string | null {
  if (!info) return null;
  const hay = `${info.driver ?? ""}|${info.name ?? ""}|${info.backend ?? ""}`.toLowerCase();
  const hit = [...BUILTIN_DENY, ...extra].find((d) => d && hay.includes(d.toLowerCase()));
  return hit
    ? `denied adapter "${info.name ?? "?"}" (driver "${info.driver ?? "?"}", backend "${info.backend ?? "?"}") — matches denylist entry "${hit}"`
    : null;
}

// ── downdraft.config.json "gpu" block ──

const ADAPTER_MODES: ReadonlySet<string> = new Set(["auto", "hardware", "software"]);
const BACKENDS: ReadonlySet<string> = new Set(["auto", "vulkan", "gl", "metal", "dx12"]);
const GPU_MODES: ReadonlySet<string> = new Set(["performance", "stability"]);

/** Apply a mode preset — granular fields set alongside it still win. */
function applyMode(policy: GpuPolicy, mode: GpuMode): void {
  if (mode === "performance") {
    policy.adapter = "hardware";
    policy.softwareFallback = false;
    policy.glFallback = false;
  } else {
    policy.adapter = "auto";
    policy.softwareFallback = true;
    policy.glFallback = true;
  }
}

/** dir → parsed "gpu" block (null = no config / no block). Cached — the
 *  file is static per boot and the resolver runs on several call sites. */
const configCache = new Map<string, Record<string, unknown> | null>();

/** Walk up from `seed` for downdraft.config.json. */
function findConfigDir(seed: string): string | null {
  let dir = seed;
  for (;;) {
    if (existsSync(join(dir, "downdraft.config.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readGpuConfigBlock(appDir?: string): Record<string, unknown> {
  const dir = appDir ?? process.env.DD_APP_DIR ?? findConfigDir(process.cwd());
  if (!dir) return {};
  if (configCache.has(dir)) return configCache.get(dir) ?? {};
  let gpu: Record<string, unknown> | null = null;
  try {
    const cfg = JSON.parse(readFileSync(join(dir, "downdraft.config.json"), "utf8"));
    if (cfg?.gpu && typeof cfg.gpu === "object") gpu = cfg.gpu;
  } catch { /* missing/invalid config — defaults apply */ }
  configCache.set(dir, gpu);
  return gpu ?? {};
}

// ── Persisted engine state (crash latch) ──

export interface GpuPersistedState {
  /** Set after repeated hardware-boot deaths — forces the software adapter
   *  until cleared (config adapter:"hardware" overrides it; the recovery
   *  fields below drive the automatic unlatch). */
  latchedAdapter?: "software";
  /** Consecutive boots that died mid hardware-attempt. */
  hardwareBootCrashes?: number;
  /** ISO timestamp of the last detected hardware-boot crash. */
  lastHardwareCrash?: string;
  /** Identity of the last hardware adapter that survived the info query —
   *  written BEFORE requestDevice on every hardware attempt, so a crash-
   *  latch records which driver stack killed it. */
  lastHardwareAdapterInfo?: AdapterIdentity;
  /** Snapshot of lastHardwareAdapterInfo taken when the latch (last)
   *  engaged. A probed adapter whose identity differs is proof the driver
   *  stack changed since the crashes — grounds to retry hardware. */
  latchedAdapterInfo?: AdapterIdentity;
  /** ISO timestamp of when the latch last (re)engaged — starts the
   *  probation window. */
  latchedAt?: string;
  /** Probation window in ms: how long after latchedAt a latched boot must
   *  wait before retrying hardware even without proof the driver changed.
   *  Doubles (capped at LATCH_RETRY_MAX_MS) each time a retry re-crashes. */
  latchRetryMs?: number;
  /** A previous recovery probe died inside requestAdapter itself — the
   *  adapter request was presumed safe, so a death there means the stack
   *  can't even be queried. Latched boots then skip the probe and only
   *  retry hardware blind on the probation schedule. */
  probeDead?: boolean;
}

function gpuStateDir(input: GpuPolicyInput): string {
  const base = input.appId
    ? resolveNativeUserDataDir(input.appId)
    : join(homedir(), ".downdraft");
  return join(base, "gpu");
}

function gpuStatePath(input: GpuPolicyInput): string {
  return join(gpuStateDir(input), "gpu-state.json");
}

function gpuSentinelPath(input: GpuPolicyInput): string {
  return join(gpuStateDir(input), "hardware-boot.pending");
}

function probeSentinelPath(input: GpuPolicyInput): string {
  return join(gpuStateDir(input), "probe-boot.pending");
}

export function readGpuState(input: GpuPolicyInput = {}): GpuPersistedState {
  try {
    const s = JSON.parse(readFileSync(gpuStatePath(input), "utf8"));
    if (s && typeof s === "object") return s as GpuPersistedState;
  } catch { /* absent/corrupt — clean state */ }
  return {};
}

function writeGpuState(input: GpuPolicyInput, state: GpuPersistedState): void {
  try {
    mkdirSync(gpuStateDir(input), { recursive: true });
    writeFileSync(gpuStatePath(input), JSON.stringify(state, null, 2));
  } catch (e) {
    log.warn("gpu", `gpu-state persist failed: ${(e as Error).message}`);
  }
}

/** Persist the hardware adapter's identity BEFORE requestDevice — if the
 *  device request kills the process, the crash latch records which driver
 *  stack did it so a later driver change can unlatch. A successful info
 *  read also clears probeDead (an adapter request that works proves the
 *  stack is queryable again). */
export function recordHardwareAttempt(
  input: GpuPolicyInput,
  info: AdapterIdentity | null | undefined,
): void {
  if (!info) return;
  const state = readGpuState(input);
  state.lastHardwareAdapterInfo = { ...info };
  delete state.probeDead;
  writeGpuState(input, state);
}

// ── Sticky-vendor ICD narrowing ──
//
// The Rust ICD filter keeps every ICD matching *present* hardware — on a
// multi-GPU host that still probes (and maps) drivers the adapter picker
// will never choose (radv pulls a ~40MB libLLVM just to lose to the dGPU).
// When a persisted lastHardwareAdapterInfo says which vendor won last boot
// and policy doesn't object, the boot can pin the ICD set to that vendor's
// ICD(s). Recovery when the pin is wrong is two-layered: the Rust filter
// ignores an allowlist that would empty the detected set (hardware
// removed/changed → full enumeration), and adapter-boot retries on a
// widened instance when a narrowed instance yields no adapter at all.

/** PCI vendor id → ICD base names matching the sysfs-derived filter set. */
const VENDOR_ICDS: Record<number, string[]> = {
  0x10de: ["nvidia_icd"],
  0x1002: ["radeon_icd"],
  0x8086: ["intel_icd", "intel_hasvk_icd"],
};

/**
 * ICD base names the next primary instance may restrict itself to, or null
 * when no narrowing applies (first boot, explicit GPU choice, software
 * latch, non-Vulkan last winner, unknown vendor, or user ICD control).
 */
export function stickyIcdAllowlist(input: GpuPolicyInput = {}): string[] | null {
  if (process.platform !== "linux") return null;
  if (process.env.DOWNDRAFT_VULKAN_ICD) return null;
  const policy = resolveGpuPolicy(input);
  if (policy.adapter === "software") return null;
  if (policy.backend !== "auto" && policy.backend !== "vulkan") return null;
  const state = readGpuState(input);
  if (state.latchedAdapter === "software") return null;
  const info = state.lastHardwareAdapterInfo;
  if (info?.backend !== "vulkan" || info.vendor === undefined) return null;
  return VENDOR_ICDS[info.vendor] ?? null;
}

// ── Policy resolution ──

function parseBool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    if (v === "1" || v.toLowerCase() === "true") return true;
    if (v === "0" || v.toLowerCase() === "false") return false;
  }
  return undefined;
}

/** Normalize the memory-hints spellings accepted in config and env. The
 *  separator-less lowercase form is canonical; hyphen/underscore/case
 *  variants keep the original env spellings working. */
function parseMemoryHints(v: unknown): GpuMemoryHints | undefined {
  if (typeof v !== "string") return undefined;
  const normalized = v.trim().toLowerCase().replace(/[-_]/g, "");
  if (normalized === "performance" || normalized === "perf") return "performance";
  if (normalized === "memory" || normalized === "memoryusage") return "memoryusage";
  return undefined;
}

export function resolveGpuPolicy(input: GpuPolicyInput = {}): GpuPolicy {
  const source: string[] = ["defaults"];
  const policy: GpuPolicy = {
    adapter: "auto",
    backend: "auto",
    memoryHints: "memoryusage",
    softwareFallback: true,
    glFallback: false,
    deny: [],
    explicitAdapter: false,
    source: "",
  };

  // downdraft.config.json "gpu" block — mode preset first, then the
  // explicit granular fields (they outrank the preset they sit beside).
  const cfg = readGpuConfigBlock(input.appDir);
  if (Object.keys(cfg).length) source.push("downdraft.config.json");
  if (typeof cfg.mode === "string" && GPU_MODES.has(cfg.mode)) {
    applyMode(policy, cfg.mode as GpuMode);
    source.push(`mode=${cfg.mode}`);
  }
  if (typeof cfg.adapter === "string" && ADAPTER_MODES.has(cfg.adapter)) {
    policy.adapter = cfg.adapter as GpuAdapterMode;
  }
  if (typeof cfg.backend === "string" && BACKENDS.has(cfg.backend)) {
    policy.backend = cfg.backend as GpuBackend;
  }
  const cfgFallback = parseBool(cfg.softwareFallback);
  if (cfgFallback !== undefined) policy.softwareFallback = cfgFallback;
  const cfgGl = parseBool(cfg.glFallback);
  if (cfgGl !== undefined) policy.glFallback = cfgGl;
  const cfgMemoryHints = parseMemoryHints(cfg.memoryHints);
  if (cfgMemoryHints) {
    policy.memoryHints = cfgMemoryHints;
    source.push(`memoryHints=${cfgMemoryHints}`);
  }
  if (Array.isArray(cfg.deny)) {
    policy.deny.push(...cfg.deny.filter((d): d is string => typeof d === "string"));
  }

  // env — spawn-time overrides, outrank the config file
  const envMode = process.env.DOWNDRAFT_GPU_MODE;
  if (envMode && GPU_MODES.has(envMode)) {
    applyMode(policy, envMode as GpuMode);
    source.push(`DOWNDRAFT_GPU_MODE=${envMode}`);
  }
  const envGpu = process.env.DOWNDRAFT_GPU;
  if (envGpu === "swiftshader") { policy.adapter = "software"; source.push("DOWNDRAFT_GPU=swiftshader"); }
  else if (envGpu === "hardware") { policy.adapter = "hardware"; source.push("DOWNDRAFT_GPU=hardware"); }
  else if (envGpu === "auto") { policy.adapter = "auto"; source.push("DOWNDRAFT_GPU=auto"); }
  const envBackend = process.env.DOWNDRAFT_GPU_BACKEND;
  if (envBackend && BACKENDS.has(envBackend)) {
    policy.backend = envBackend as GpuBackend;
    source.push(`DOWNDRAFT_GPU_BACKEND=${envBackend}`);
  }
  const envFallback = parseBool(process.env.DOWNDRAFT_GPU_FALLBACK);
  if (envFallback !== undefined) { policy.softwareFallback = envFallback; source.push("DOWNDRAFT_GPU_FALLBACK"); }
  const envMemoryHints = parseMemoryHints(process.env.DOWNDRAFT_GPU_MEMORY_HINTS);
  if (envMemoryHints) {
    policy.memoryHints = envMemoryHints;
    source.push(`DOWNDRAFT_GPU_MEMORY_HINTS=${envMemoryHints}`);
  }
  const envDeny = process.env.DOWNDRAFT_GPU_DENY;
  if (envDeny) {
    policy.deny.push(...envDeny.split(",").map((d) => d.trim()).filter(Boolean));
    source.push("DOWNDRAFT_GPU_DENY");
  }

  policy.explicitAdapter = policy.adapter !== "auto";

  // Persisted crash latch — applies only when nothing explicitly chose the
  // adapter (auto). An explicit hardware/software choice wins.
  if (policy.adapter === "auto") {
    const state = readGpuState(input);
    if (state.latchedAdapter === "software") {
      policy.adapter = "software";
      source.push(`gpu-state latch (${state.hardwareBootCrashes ?? "?"} hardware-boot crashes)`);
    }
  }

  // The software adapter doesn't exist on every backend — GLES has no
  // fallback adapters at all (llvmpipe lives on Vulkan, WARP on Dx12). A
  // software resolution must therefore relax a GL-only backend restriction
  // so the fallback adapter can come from any backend.
  if (policy.adapter === "software" && policy.backend === "gl") {
    source.push("backend=gl → auto (software adapter)");
    policy.backend = "auto";
  }

  policy.source = source.join(" → ");
  return policy;
}

// ── Boot plan + crash sentinel ──

/** After this many consecutive hardware-boot deaths, latch the app onto
 *  the software adapter until gpu-state.json is removed, the config
 *  explicitly requests hardware, or a recovery path (below) unlatches it. */
export const CRASH_LATCH_THRESHOLD = 2;

/** Crash-latch recovery: a latched boot retries the hardware adapter when
 *  a probe shows the adapter/driver identity differs from the stack that
 *  crashed (driver updated/reinstalled) — or unconditionally once the
 *  probation window has elapsed. A retry that dies re-latches and doubles
 *  the window, capped at LATCH_RETRY_MAX_MS. */
export const LATCH_RETRY_BASE_MS = 24 * 60 * 60 * 1000;
export const LATCH_RETRY_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** Per-process identity stamped into the sentinel — the dev shell's early
 *  boot and createNativeHost both plan within ONE process; a sentinel that
 *  carries our nonce is our own in-flight attempt, not a previous crash. */
const PROCESS_NONCE = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export interface GpuBootPlan {
  /** The resolved policy (post-latch). */
  policy: GpuPolicy;
  /** Attempt the real adapter first? False → go straight to the software
   *  adapter (explicit software mode or latched after crashes). Flipped to
   *  true by retryHardware() when a latch-recovery check wins. */
  readonly tryHardwareFirst: boolean;
  /** True when a stale sentinel from a previous dead boot was detected. */
  detectedCrash: boolean;
  /** The software adapter was chosen by the crash latch — not an explicit
   *  software request — so the boot may probe the environment for a reason
   *  to unlatch (changed driver stack, elapsed probation). */
  latched: boolean;
  /** A previous recovery probe died inside requestAdapter — skip probing
   *  this boot; recovery can only retry blind on the probation schedule. */
  probeDead: boolean;
  /** The probation window since the latch has elapsed — a latched boot may
   *  retry hardware even without proof the driver stack changed. */
  probationDue(): boolean;
  /** For a latched boot: a human-readable reason the persisted latch no
   *  longer applies to this adapter (changed driver stack or elapsed
   *  probation), or null to stay on software. Call with the probed
   *  adapter's info — cheap and safe (requestDevice is the abort risk,
   *  not the info query). */
  latchRecoveryReason(info: AdapterIdentity | null | undefined): string | null;
  /** Arm/disarm the probe sentinel around a recovery probe's
   *  requestAdapter+info. A stale probe sentinel next boot sets
   *  probeDead. */
  beginProbe(): void;
  endProbe(): void;
  /** Override the latch and run a hardware attempt — flips
   *  tryHardwareFirst and arms the hardware-boot sentinel. Must run
   *  before requestDevice. */
  retryHardware(reason: string): void;
  /** Call when the GPU stack is proven healthy — the first presented frame
   *  (NativeCanvasContext's first acquire) or a clean host teardown. Clears
   *  the sentinel and the crash counter; also clears the latch when the
   *  healthy boot ran on hardware. Idempotent. */
  markHealthy(): void;
}

/**
 * Resolve the GPU plan for this boot and arm the crash sentinel when a
 * hardware adapter will be attempted. MUST run before the adapter request —
 * a driver that aborts mid-request leaves the sentinel behind for the next
 * boot to find.
 */
export function planGpuBoot(input: GpuPolicyInput = {}): GpuBootPlan {
  const policy = resolveGpuPolicy(input);
  const sentinelPath = gpuSentinelPath(input);
  const probePath = probeSentinelPath(input);
  // An explicit adapter choice (env/config) overrides the crash latch —
  // the user asked for this mode on purpose.
  const explicitAdapter = policy.explicitAdapter;

  const state = readGpuState(input);
  let detectedCrash = false;

  const consumeMarker = (path: string): boolean => {
    let stale = true;
    try {
      const marker = JSON.parse(readFileSync(path, "utf8"));
      stale = marker?.nonce !== PROCESS_NONCE;
    } catch { /* unparseable marker — treat as stale */ }
    try { rmSync(path); } catch { /* already gone */ }
    return stale;
  };

  // A stale probe sentinel means a recovery probe died inside
  // requestAdapter — presumed safe, so the stack can't even be queried.
  // Probing is poisoned for this state dir; recovery falls back to blind
  // probation retries.
  if (existsSync(probePath) && consumeMarker(probePath)) {
    state.probeDead = true;
    writeGpuState(input, state);
    log.error("gpu",
      "previous hardware probe died inside the adapter request — disabling latch probes");
  }

  if (existsSync(sentinelPath) && consumeMarker(sentinelPath)) {
    detectedCrash = true;
    state.hardwareBootCrashes = (state.hardwareBootCrashes ?? 0) + 1;
    state.lastHardwareCrash = new Date().toISOString();
    const alreadyLatched = state.latchedAdapter === "software";
    if (!explicitAdapter &&
        (alreadyLatched || (state.hardwareBootCrashes ?? 0) >= CRASH_LATCH_THRESHOLD)) {
      // (Re)latch — a probation retry that died doubles the wait window.
      state.latchRetryMs = alreadyLatched
        ? Math.min((state.latchRetryMs ?? LATCH_RETRY_BASE_MS) * 2, LATCH_RETRY_MAX_MS)
        : LATCH_RETRY_BASE_MS;
      state.latchedAdapter = "software";
      state.latchedAt = new Date().toISOString();
      state.latchedAdapterInfo = state.lastHardwareAdapterInfo ?? state.latchedAdapterInfo;
    }
    writeGpuState(input, state);
    log.error("gpu",
      `previous hardware GPU boot died before first frame (crash #${state.hardwareBootCrashes})` +
      (state.latchedAdapter && !explicitAdapter ? " — latching software adapter" : ""));
  }
  // The marker is consumed — a boot that now goes software-only (latched)
  // must not leave it behind to be re-counted next boot.

  // Re-apply the latch the stale-sentinel pass may just have set.
  if (policy.adapter === "auto" && state.latchedAdapter === "software") {
    policy.adapter = "software";
  }

  const latched = !explicitAdapter && state.latchedAdapter === "software";
  const probeDead = state.probeDead === true;

  let tryHardwareFirst = policy.adapter !== "software";

  const armSentinel = (): void => {
    try {
      mkdirSync(gpuStateDir(input), { recursive: true });
      writeFileSync(sentinelPath, JSON.stringify({ nonce: PROCESS_NONCE, pid: process.pid, ts: Date.now() }));
      // Clean exits aren't crashes — disarm on process exit so apps that
      // quit before first frame don't false-positive the next boot.
      process.once("exit", clearSentinel);
    } catch { /* no writable state dir — sentinel just doesn't arm */ }
  };

  if (tryHardwareFirst) armSentinel();

  function clearSentinel(): void {
    try { rmSync(sentinelPath); } catch { /* already gone */ }
  }

  const probationDue = (): boolean => {
    if (!latched) return false;
    const at = Date.parse(state.latchedAt ?? "");
    return Number.isFinite(at) &&
      Date.now() - at >= (state.latchRetryMs ?? LATCH_RETRY_BASE_MS);
  };

  const latchRecoveryReason = (info: AdapterIdentity | null | undefined): string | null => {
    if (!latched) return null;
    if (adapterIdentityChanged(state.latchedAdapterInfo, info)) {
      const prev = state.latchedAdapterInfo;
      return `driver stack changed since the latch ` +
        `(${[prev?.driver, prev?.driverInfo].filter(Boolean).join(" ") || "?"} → ` +
        `${[info?.driver, info?.driverInfo].filter(Boolean).join(" ") || "?"})`;
    }
    if (probationDue()) return "crash-latch probation elapsed";
    return null;
  };

  const retryHardware = (reason: string): void => {
    if (!latched || tryHardwareFirst) return;
    tryHardwareFirst = true;
    log.warn("gpu", `crash-latch recovery: ${reason} — retrying the hardware adapter`);
    armSentinel();
  };

  const beginProbe = (): void => {
    try {
      mkdirSync(gpuStateDir(input), { recursive: true });
      writeFileSync(probePath, JSON.stringify({ nonce: PROCESS_NONCE, pid: process.pid, ts: Date.now() }));
    } catch { /* no writable state dir — probe guard just doesn't arm */ }
  };
  const endProbe = (): void => {
    try { rmSync(probePath); } catch { /* already gone */ }
  };

  let marked = false;
  const markHealthy = (): void => {
    if (marked) return;
    marked = true;
    clearSentinel();
    const s = readGpuState(input);
    // A proven-healthy boot resets the crash streak; a healthy HARDWARE
    // attempt also clears the latch (explicit hardware choice or a
    // successful recovery retry that now works).
    if ((s.hardwareBootCrashes ?? 0) > 0 || (s.latchedAdapter && tryHardwareFirst)) {
      const next: GpuPersistedState = { ...s, hardwareBootCrashes: 0 };
      if (tryHardwareFirst) {
        delete next.latchedAdapter;
        delete next.latchedAdapterInfo;
        delete next.latchedAt;
        delete next.latchRetryMs;
        delete next.probeDead;
      }
      writeGpuState(input, next);
    }
  };

  return {
    policy,
    get tryHardwareFirst() { return tryHardwareFirst; },
    detectedCrash,
    latched,
    probeDead,
    probationDue,
    latchRecoveryReason,
    beginProbe,
    endProbe,
    retryHardware,
    markHealthy,
  };
}
