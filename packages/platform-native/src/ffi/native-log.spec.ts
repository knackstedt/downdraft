import { describe, expect, it } from "bun:test";
import { parseNativeLogEntry } from "./native-log";

describe("parseNativeLogEntry", () => {
  it("parses level, module, and message", () => {
    expect(parseNativeLogEntry("3\tgpu\tsurface configure failed")).toEqual({
      level: "warn",
      module: "gpu",
      message: "surface configure failed",
    });
  });

  it("preserves tabs inside the message", () => {
    expect(parseNativeLogEntry("4\twebui\tone\ttwo")?.message).toBe("one\ttwo");
  });

  it("rejects malformed entries", () => {
    expect(parseNativeLogEntry("")).toBeNull();
    expect(parseNativeLogEntry("x\tgpu\tmsg")).toBeNull();
    expect(parseNativeLogEntry("9\tgpu\tmsg")).toBeNull();
    expect(parseNativeLogEntry("4\t\tmsg")).toBeNull();
    expect(parseNativeLogEntry("4\tgpu")).toBeNull();
  });
});
