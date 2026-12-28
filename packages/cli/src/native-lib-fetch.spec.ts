import { platformLibCandidates } from "../scripts/native-lib-fetch.mjs";

describe("platformLibCandidates", () => {
  it("probes the full native artifact package before platform-native's partial postinstall dir", () => {
    const candidates = platformLibCandidates(
      "linux-x64",
      "/workspace/downdraft",
      "/app/node_modules/@downdraft/platform-native",
      "/app/node_modules/@downdraft/native-linux-x64",
    );

    const fullBundle = candidates.indexOf("/app/node_modules/@downdraft/native-linux-x64/lib");
    const postinstall = candidates.indexOf("/app/node_modules/@downdraft/platform-native/native/linux-x64");
    expect(fullBundle).toBeGreaterThanOrEqual(0);
    expect(postinstall).toBeGreaterThanOrEqual(0);
    expect(fullBundle).toBeLessThan(postinstall);
  });

  it("dedupes repeated roots and omits missing packages", () => {
    const candidates = platformLibCandidates(
      "linux-x64",
      "/same",
      "/same/packages/platform-native",
      null,
    );

    expect(candidates).toEqual([
      "/same/packages/platform-native/native/linux-x64",
      "/same/packages/platform-native/linux-x64",
    ]);
  });
});
