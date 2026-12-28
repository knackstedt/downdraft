// ============================================================================
// native-log.ts — drain queued Rust diagnostics into createLogger()
//
// Downdraft cdylibs never print routine diagnostics to stdout/stderr. They
// queue `level\tmodule\tmessage` entries in the shared Rust logging crate
// and export `dd_native_log_next`; every successful ABI handshake installs a
// pump for that library here. Queues are per-cdylib (the crate is statically
// linked), so this module keeps one bridge per resolved library path and one
// process-wide unref'd interval.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { realpathSync } from "node:fs";
import { dlopen, ptr, type ptr as NativePtr } from "./ffi-adapter";

const log = createLogger("info");

/** Numeric levels emitted by native-shared/logging. */
const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
type NativeLogLevel = (typeof LEVELS)[number];

/** Must stay comfortably above MAX_WIRE_BYTES in native-shared/logging. */
const WIRE_BUFFER_BYTES = 16 * 1024;
const POLL_MS = 25;

export interface NativeLogEntry {
  level: NativeLogLevel;
  module: string;
  message: string;
}

/** Parse one `level\tmodule\tmessage` wire entry. Null means malformed input. */
export function parseNativeLogEntry(wire: string): NativeLogEntry | null {
  const first = wire.indexOf("\t");
  const second = first < 0 ? -1 : wire.indexOf("\t", first + 1);
  if (first <= 0 || second <= first + 1) return null;
  const level = LEVELS[Number(wire.slice(0, first))];
  if (!level) return null;
  return {
    level,
    module: wire.slice(first + 1, second),
    message: wire.slice(second + 1),
  };
}

function emit(entry: NativeLogEntry): void {
  switch (entry.level) {
    case "trace": log.trace(entry.module, entry.message); break;
    case "debug": log.debug(entry.module, entry.message); break;
    case "info": log.info(entry.module, entry.message); break;
    case "warn": log.warn(entry.module, entry.message); break;
    case "error": log.error(entry.module, entry.message); break;
    case "fatal": log.fatal(entry.module, entry.message); break;
  }
}

interface NativeLogBridge {
  next: (out: NativePtr, cap: number) => number | bigint;
  buffer: Uint8Array;
  bufferPtr: NativePtr;
}

const bridges = new Map<string, NativeLogBridge>();
const probed = new Set<string>();
let pumpStarted = false;

function canonicalPath(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

function drainBridge(bridge: NativeLogBridge): void {
  const decoder = new TextDecoder();
  // A malformed native implementation could theoretically fail to make
  // progress; cap the drain so one bad library cannot starve the others.
  for (let i = 0; i < 256; i++) {
    const n = Number(bridge.next(bridge.bufferPtr, bridge.buffer.byteLength));
    if (n <= 0) break;
    if (n >= bridge.buffer.byteLength) {
      // dd_native_log_next returns required capacity without popping when the
      // buffer is too small. Our buffer is twice the wire cap, so this means
      // the library is not implementing the documented contract.
      log.error("native-log", "native log entry exceeded the wire buffer — entry left queued");
      break;
    }
    const entry = parseNativeLogEntry(decoder.decode(bridge.buffer.subarray(0, n)));
    if (entry) emit(entry);
    else log.error("native-log", "dropped a malformed native log entry");
  }
}

function drainAll(): void {
  bridges.forEach((bridge) => {
    try { drainBridge(bridge); } catch (e) {
      log.warn("native-log", `native log drain failed: ${(e as Error)?.message ?? e}`);
    }
  });
}

function unrefTimer(timer: unknown): void {
  if (timer && typeof timer === "object" && typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
    return;
  }
  const Deno = (globalThis as { Deno?: { unrefTimer?: (id: number) => void } }).Deno;
  if (typeof timer === "number" && typeof Deno?.unrefTimer === "function") {
    Deno.unrefTimer(timer);
  }
}

function startPump(): void {
  if (pumpStarted) return;
  pumpStarted = true;
  const timer = setInterval(drainAll, POLL_MS);
  unrefTimer(timer);
  const proc = (globalThis as { process?: { once?: (event: string, cb: () => void) => void } }).process;
  proc?.once?.("exit", drainAll);
}

/**
 * Install a drain pump for one native library. Returns true when the
 * required `dd_native_log_next` export was found; the ABI handshake treats
 * a missing export as an incomplete/stale artifact.
 */
export function installNativeLogBridge(libPath: string): boolean {
  const key = canonicalPath(libPath);
  if (bridges.has(key)) return true;
  if (probed.has(key)) return false;
  probed.add(key);
  try {
    const { symbols } = dlopen(libPath, {
      dd_native_log_next: { args: ["ptr", "usize"], returns: "usize" },
    });
    const buffer = new Uint8Array(WIRE_BUFFER_BYTES);
    const bridge: NativeLogBridge = {
      next: symbols.dd_native_log_next as NativeLogBridge["next"],
      buffer,
      bufferPtr: ptr(buffer),
    };
    bridges.set(key, bridge);
    drainBridge(bridge);
    startPump();
    return true;
  } catch {
    return false;
  }
}

/** Test hook: synchronously drain every installed bridge. */
export function drainNativeLogBridgesForTest(): void {
  drainAll();
}
