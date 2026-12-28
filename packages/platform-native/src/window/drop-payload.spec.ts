// ============================================================================
// drop-payload.spec.ts — pure DROP_FILE decoding contract coverage
// ============================================================================

import { describe, expect, test } from "bun:test";
import { resolvePlatformLibrary } from "../ffi/lib-paths";
import { decodeInlineDropPath, DROP_PATH_PULL_MAX_BYTES, pullDropPath, pullDropPayload } from "./drop-payload";
import { winDrop } from "./window-ffi";

function inline(path: string): Uint8Array {
  const buf = new Uint8Array(64);
  buf.fill(0xaa);
  const bytes = new TextEncoder().encode(path);
  buf.set(bytes.subarray(0, 55));
  buf[Math.min(bytes.length, 55)] = 0;
  return buf;
}

function mockPull(path: string, calls: string[]) {
  const bytes = new TextEncoder().encode(path);
  const needed = bytes.length + 1;
  return (id: number, out: unknown, maxLen: number): number => {
    calls.push(out === null || maxLen === 0 ? "size" : "copy");
    if (id <= 0) return 0;
    if (out === null || maxLen === 0) return needed;
    if (!(out instanceof Uint8Array)) return 0;
    out.fill(0);
    out.set(bytes.subarray(0, Math.max(0, Math.min(bytes.length, maxLen - 1))));
    return needed;
  };
}

describe("drop payload decoding", () => {
  test("pulls a long unicode path out-of-band without truncation", () => {
    const path = `/tmp/${"very-long-directory-".repeat(12)}/héllo--🙂.txt`;
    expect(path.length).toBeGreaterThan(55);
    const calls: string[] = [];
    expect(pullDropPath(42, inline("short.txt"), mockPull(path, calls))).toBe(path);
    expect(calls).toEqual(["size", "copy"]);
  });

  test("missing puller falls back to the inline preview", () => {
    expect(pullDropPath(0, inline("/tmp/short.txt"))).toBe("/tmp/short.txt");
  });

  test("failed/empty pull falls back to the inline preview", () => {
    expect(pullDropPath(42, inline("/tmp/short.txt"), () => 0)).toBe("/tmp/short.txt");
  });

  test("oversized reported payloads are not allocated", () => {
    let called = 0;
    const pull = (_id: number, out: unknown) => {
      called++;
      return out === null ? DROP_PATH_PULL_MAX_BYTES + 1 : 0;
    };
    expect(pullDropPath(42, inline("/tmp/short.txt"), pull)).toBe("/tmp/short.txt");
    expect(called).toBe(1);
  });


  test("exact non-UTF8 bytes survive beside the lossy display string", () => {
    const bytes = new Uint8Array([0x2f, 0x74, 0x6d, 0x70, 0x2f, 0xff, 0x2e, 0x74, 0x78, 0x74]);
    const pull = (_id: number, out: unknown) => {
      if (out === null) return bytes.length + 1;
      if (!(out instanceof Uint8Array)) return 0;
      out.fill(0);
      out.set(bytes);
      return bytes.length + 1;
    };
    const payload = pullDropPayload(9, inline("x"), pull);
    expect(payload.path).toBe("/tmp/�.txt");
    expect([...(payload.pathBytes ?? [])]).toEqual([...bytes]);
  });

  test("inline decoding stops at NUL before unrelated event bytes", () => {
    const bytes = new Uint8Array(64);
    bytes.fill(0x61);
    bytes.set(new TextEncoder().encode("/tmp/a"));
    bytes[6] = 0;
    expect(decodeInlineDropPath(bytes)).toBe("/tmp/a");
  });
});


describe("native drop payload FFI", () => {
  const libPath = resolvePlatformLibrary(true);
  const itIf = (cond: boolean) =>
    cond ? test : (test as unknown as { skip: typeof test }).skip;

  itIf(!!libPath)("dd_window_drop_path resolves and empty ids report no payload", () => {
    expect(winDrop.dd_window_drop_path).toBeFunction();
    expect(winDrop.dd_window_drop_path!(0, null as never, 0)).toBe(0);
    expect(winDrop.dd_window_drop_path!(2_000_000_000, null as never, 0)).toBe(0);
  });
});
