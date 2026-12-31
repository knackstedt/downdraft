import { isVideoTextureSupported, VideoTextureSource } from "./video-texture";

describe("VideoTextureSource runtime support", () => {
  const originalHTMLVideoElement = (globalThis as { HTMLVideoElement?: unknown }).HTMLVideoElement;

  afterEach(() => {
    (globalThis as { HTMLVideoElement?: unknown }).HTMLVideoElement = originalHTMLVideoElement;
  });

  it("reports unsupported and fails explicitly without HTMLVideoElement", () => {
    delete (globalThis as { HTMLVideoElement?: unknown }).HTMLVideoElement;
    expect(isVideoTextureSupported()).toBe(false);
    expect(() => new VideoTextureSource({ device: {} as GPUDevice })).toThrow(/native decoded video frames/);
  });

  it("constructs in a browser-like video runtime", () => {
    (globalThis as { HTMLVideoElement?: unknown }).HTMLVideoElement = class {};
    expect(isVideoTextureSupported()).toBe(true);
    const source = new VideoTextureSource({ device: {} as GPUDevice });
    source.destroy();
  });
});
