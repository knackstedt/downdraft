// text-payload.spec.ts — pure text side-channel decoding contract coverage

import { describe, expect, test } from "bun:test";
import { pullTextPayload, TEXT_PAYLOAD_PULL_MAX_BYTES } from "./text-payload";

function inline(text: string): Uint8Array {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(text).subarray(0, 31));
  return out;
}

describe("text payload decoding", () => {
  test("pulls a long unicode commit out-of-band without truncation", () => {
    const text = `commit-${"".repeat(80)}-done`;
    const bytes = new TextEncoder().encode(text);
    let copies = 0;
    const pull = (_id: number, out: unknown, maxLen: number) => {
      if (!out || maxLen === 0) return bytes.length + 1;
      (out as Uint8Array).set(bytes);
      (out as Uint8Array)[bytes.length] = 0;
      copies++;
      return bytes.length + 1;
    };
    expect(pullTextPayload(4, inline("short"), pull)).toBe(text);
    expect(copies).toBe(1);
  });

  test("falls back to the inline preview when the pull is absent or fails", () => {
    expect(pullTextPayload(0, inline("abc"))).toBe("abc");
    expect(pullTextPayload(4, inline("abc"), () => 0)).toBe("abc");
    expect(pullTextPayload(4, inline("abc"), () => { throw new Error("missing"); })).toBe("abc");
  });

  test("oversized reported payloads are not allocated", () => {
    expect(pullTextPayload(4, inline("abc"), () => TEXT_PAYLOAD_PULL_MAX_BYTES + 1)).toBe("abc");
  });

  test("empty preedit payloads decode as empty", () => {
    expect(pullTextPayload(4, inline(""), () => 1)).toBe("");
  });
});
