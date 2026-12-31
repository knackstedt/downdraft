// ============================================================================
// abi.ts — ABI version handshake for Downdraft native cdylibs
//
// The JS FFI specs and native cdylibs ship in lockstep, but the library
// search path (lib-paths.ts) can pick up a stale artifact — an old dev build
// in target/, a fetched artifact from a previous version, or a packaged
// binary's bundled lib. Before the handshake existed, a stale lib surfaced
// as "Symbol X not found" at best and silent signature mismatches at worst.
//
// Every native cdylib exports dd_abi_version(). Loaders bind that symbol
// alone before their full FFI spec and compare it with the expected ABI for
// that library. Mismatch (or a lib old enough to lack the export) fails
// immediately with an actionable message. A current-version library must
// also export dd_native_log_next so Rust diagnostics can be drained into the
// standard logger instead of bypassing it on stderr.
// ============================================================================

import { dlopen } from "./ffi-adapter";
import { installNativeLogBridge } from "./native-log";

/** Must equal DD_ABI_VERSION in native-rs/src/lib.rs. Bump together. */
export const EXPECTED_PLATFORM_ABI = 4;

/** Companion cdylib ABI versions. Each must equal the matching
 * DD_*_ABI_VERSION constant in its Rust crate. Bump together whenever that
 * library's exported symbol surface or wire layout changes. These libraries
 * ship in lockstep with the platform package, so the registry lives beside
 * the handshake rather than being duplicated by every consumer. */
export const EXPECTED_CONTROLLER_ABI = 2;
export const EXPECTED_SECRETS_ABI = 2;
export const EXPECTED_ACCESSIBILITY_ABI = 1;
export const EXPECTED_PHYSICS_ABI = 2;
export const EXPECTED_OSR_ABI = 2;
export const EXPECTED_AUDIO_ABI = 2;
export const EXPECTED_WEBUI_ABI = 2;

export const NATIVE_ABI_ERROR_CODE = "DOWNDRAFT_NATIVE_ABI";

export type NativeAbiStatus = "current" | "mismatch" | "legacy" | "unavailable";

export interface NativeAbiProbe {
  status: NativeAbiStatus;
  version: number | null;
  detail?: string;
}

export class NativeAbiError extends Error {
  readonly code = NATIVE_ABI_ERROR_CODE;
  readonly status: Exclude<NativeAbiStatus, "current">;
  readonly libPath: string;
  readonly libName: string;

  constructor(message: string, status: Exclude<NativeAbiStatus, "current">, libPath: string, libName: string) {
    super(message);
    this.name = "NativeAbiError";
    this.status = status;
    this.libPath = libPath;
    this.libName = libName;
  }
}

const probes = new Map<string, NativeAbiProbe>();

function errorMessage(e: unknown): string {
  return (e as Error)?.message ?? String(e);
}

/**
 * Probe only dd_abi_version. Cached per (path, expected ABI): native artifacts
 * cannot be replaced underneath an already-running process in a way that makes
 * a later dlopen safe, and every caller in the process should agree on the
 * first diagnosis.
 */
export function probeNativeAbi(libPath: string, expectedAbi: number): NativeAbiProbe {
  const key = `${libPath}\0${expectedAbi}`;
  const hit = probes.get(key);
  if (hit) return hit;

  let probe: NativeAbiProbe;
  try {
    const { symbols } = dlopen(libPath, {
      dd_abi_version: { args: [], returns: "u32" },
    });
    const version = Number((symbols.dd_abi_version as () => number)());
    probe = {
      status: version === expectedAbi ? "current" : "mismatch",
      version,
    };
  } catch (e) {
    const detail = errorMessage(e);
    probe = {
      status: detail.includes("dd_abi_version") ? "legacy" : "unavailable",
      version: null,
      detail,
    };
  }
  probes.set(key, probe);
  return probe;
}

const DEFAULT_RECOVERY =
  'Use native artifacts built from the same Downdraft revision as the JS packages ' +
  '(engine repo: "bun run build:native"; prebuilt install: "bun run fetch:native").';

/**
 * Assert that a native library exports the ABI version this JS build expects.
 * `libName` is the resolver base name (downdraft_audio, downdraft_blitz_osr,
 * ...) and is used only for diagnostics.
 */
export function assertNativeAbi(libPath: string, libName: string, expectedAbi: number, recovery = DEFAULT_RECOVERY): void {
  const probe = probeNativeAbi(libPath, expectedAbi);
  if (probe.status === "current") {
    // The queued-log drain export is part of the ABI contract. Rejecting a
    // numerically-current artifact that lacks it keeps a partial/stale native
    // build from silently reintroducing stderr diagnostics.
    if (!installNativeLogBridge(libPath)) {
      throw new NativeAbiError(
        `${libPath} has ${libName} ABI version ${expectedAbi} but does not export ` +
          `dd_native_log_next. The artifact is incomplete or was built from a partial native revision. ${recovery}`,
        "mismatch",
        libPath,
        libName,
      );
    }
    return;
  }

  let message: string;
  if (probe.status === "mismatch") {
    message =
      `${libPath} has ${libName} ABI version ${probe.version}, but this build expects ` +
      `${expectedAbi}. The artifact is stale or comes from a different Downdraft revision. ${recovery}`;
  } else if (probe.status === "legacy") {
    message =
      `${libPath} does not export dd_abi_version — this ${libName} artifact predates ABI ` +
      `versioning and cannot be proven compatible with this build. Treat it as stale. ${recovery} ` +
      `Underlying error: ${probe.detail}`;
  } else {
    message =
      `${libPath} could not be loaded for ${libName} ABI verification. This is usually a missing ` +
      `native dependency, wrong architecture, or corrupt artifact. ${recovery} Underlying error: ${probe.detail}`;
  }
  throw new NativeAbiError(message, probe.status, libPath, libName);
}

/**
 * Assert the platform library ABI. Kept as a named convenience because the
 * platform lib is the hard dependency every window/GPU/image loader shares.
 */
export function assertPlatformAbi(libPath: string): void {
  assertNativeAbi(libPath, "downdraft_platform", EXPECTED_PLATFORM_ABI);
}

export function isNativeAbiError(e: unknown): e is NativeAbiError {
  return e instanceof NativeAbiError || (e as { code?: string })?.code === NATIVE_ABI_ERROR_CODE;
}

/**
 * Turn a low-level dlopen error into an actionable artifact diagnosis. In
 * particular, preserve the exact missing export — that is the most reliable
 * signal that a fetched or locally built artifact is older than the JS spec.
 */
export function formatNativeLibraryError(libPath: string, libName: string, error: unknown, recovery = DEFAULT_RECOVERY): string {
  const detail = errorMessage(error);
  if (isNativeAbiError(error)) return detail;

  const missing =
    detail.match(/Symbol ["']([A-Za-z_]\w*)["'] not found/i)?.[1]
    ?? detail.match(/Cannot find function ["']?([A-Za-z_]\w*)["']?/i)?.[1]
    ?? detail.match(/undefined symbol[:\s]+([A-Za-z_]\w*)/i)?.[1]
    ?? null;
  if (missing === "dd_abi_version") {
    return `${libPath} is a stale ${libName} artifact — it predates ABI versioning ` +
      `(missing dd_abi_version). ${recovery} Underlying error: ${detail}`;
  }
  if (missing) {
    return `${libPath} is a stale or incompatible ${libName} artifact — required FFI export ` +
      `${missing} is missing. ${recovery} Underlying error: ${detail}`;
  }
  return `${libName} failed to load from ${libPath}: ${detail}`;
}
