import { XRModule } from "./xr-module";

describe("XRModule native runtime scoping", () => {
  const nativeHostKey = "__nativeHost";
  const globalScope = globalThis as Record<string, unknown>;
  let previousNativeHost: unknown;

  beforeEach(() => {
    previousNativeHost = globalScope[nativeHostKey];
    globalScope[nativeHostKey] = {};
  });

  afterEach(() => {
    if (previousNativeHost === undefined) delete globalScope[nativeHostKey];
    else globalScope[nativeHostKey] = previousNativeHost;
  });

  it("reports XR as unavailable on the native runtime", async () => {
    const module = new XRModule({ device: {} as GPUDevice });

    expect(module.isAvailable()).toBe(false);
    await expect(module.isSupported()).resolves.toBe(false);
  });

  it("fails enterVR explicitly on the native runtime", async () => {
    const module = new XRModule({ device: {} as GPUDevice });

    await expect(module.enterVR()).rejects.toThrow("XR is not supported on the native runtime");
  });
});
