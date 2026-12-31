// ============================================================================
// native-abi-sync.spec.ts — static synchronization checks for companion
// cdylib ABI handshakes. Runtime loaders compare dd_abi_version() against the
// EXPECTED_* constants in src/ffi/abi.ts; these tests keep the Rust and TS
// sides from drifting when a spec changes.
// ============================================================================

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const abiTs = readFileSync(join(repoRoot, "packages/platform-native/src/ffi/abi.ts"), "utf8");

const CASES = [
  ["EXPECTED_PLATFORM_ABI", "DD_ABI_VERSION", "packages/platform-native/native-rs/src/lib.rs"],
  ["EXPECTED_CONTROLLER_ABI", "DD_CONTROLLER_ABI_VERSION", "packages/platform-native/native-controller/src/lib.rs"],
  ["EXPECTED_SECRETS_ABI", "DD_SECRETS_ABI_VERSION", "packages/platform-native/native-secrets/src/lib.rs"],
  ["EXPECTED_ACCESSIBILITY_ABI", "DD_ACCESSIBILITY_ABI_VERSION", "packages/platform-native/native-accessibility/src/lib.rs"],
  ["EXPECTED_PHYSICS_ABI", "DD_PHYSICS_ABI_VERSION", "packages/engine/libraries/physics-native/native/src/lib.rs"],
  ["EXPECTED_OSR_ABI", "DD_OSR_ABI_VERSION", "packages/engine/libraries/blitz-ui/native-osr/src/lib.rs"],
  ["EXPECTED_AUDIO_ABI", "DD_AUDIO_ABI_VERSION", "packages/engine/libraries/audio-kira/native/src/lib.rs"],
  ["EXPECTED_WEBUI_ABI", "DD_WEBUI_ABI_VERSION", "packages/engine/libraries/webui/native-cef/src/lib.rs"],
  ["EXPECTED_WEBUI_ABI", "DD_WEBUI_ABI_VERSION", "packages/engine/libraries/webui/native-wpe/src/lib.rs"],
] as const;

function tsVersion(name: string): number {
  const m = abiTs.match(new RegExp(`export const ${name} = (\\d+);`));
  if (!m) throw new Error(`${name} missing from platform-native/src/ffi/abi.ts`);
  return Number(m[1]);
}

function rustVersion(file: string, name: string): number {
  const src = readFileSync(join(repoRoot, file), "utf8");
  const m = src.match(new RegExp(`pub const ${name}: u32 = (\\d+);`));
  if (!m) throw new Error(`${name} missing from ${file}`);
  return Number(m[1]);
}

describe("companion native ABI handshakes", () => {
  CASES.forEach(([tsName, rustName, file]) => {
    it(`${file} exports dd_abi_version at the expected version`, () => {
      const src = readFileSync(join(repoRoot, file), "utf8");
      expect(src).toContain("fn dd_abi_version");
      expect(src).toContain("dd_native_log_export!()");
      expect(rustVersion(file, rustName)).toBe(tsVersion(tsName));
    });
  });

  it("android shell retains the statically linked platform ABI exports", () => {
    const src = readFileSync(join(repoRoot, "packages/android-shell/src/lib.rs"), "utf8");
    expect(src).toContain("RETAIN_PLATFORM_ABI_EXPORT");
    expect(src).toContain("downdraft_platform::dd_abi_version");
    expect(src).toContain("RETAIN_PLATFORM_LOG_EXPORT");
    expect(src).toContain("downdraft_platform::dd_native_log_next");
  });

  it("formats missing-symbol dlopen failures as stale-artifact diagnostics", async () => {
    const { formatNativeLibraryError } = await import("../src/ffi/abi");
    const msg = formatNativeLibraryError(
      "/x/libdowndraft_blitz_osr.so",
      "downdraft_blitz_osr",
      new Error('Symbol "dd_osr_frame_bands" not found in "/x/libdowndraft_blitz_osr.so"'),
    );
    expect(msg).toContain("stale or incompatible");
    expect(msg).toContain("dd_osr_frame_bands");
    expect(msg).toContain("bun run build:native");

    const legacy = formatNativeLibraryError(
      "/x/libdowndraft_audio.so",
      "downdraft_audio",
      new Error('Symbol "dd_abi_version" not found in "/x/libdowndraft_audio.so"'),
    );
    expect(legacy).toContain("predates ABI versioning");
    expect(legacy).toContain("dd_abi_version");

    const nodeStyle = formatNativeLibraryError(
      "/x/libdowndraft_physics.so",
      "downdraft_physics",
      new Error("Cannot find function 'dd_vehicle_create' in shared library"),
    );
    expect(nodeStyle).toContain("stale or incompatible");
    expect(nodeStyle).toContain("dd_vehicle_create");
  });
});
