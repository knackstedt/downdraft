// GPU-raster verification — boots the real wgpu stack headlessly, encodes
// a document into a vello scene inside the OSR cdylib (dd_osr_frame_vello),
// hands the Encoding pointer to the platform lib (wgpu_shim_vello_render),
// and compares the shaded texture against the same doc's vello_cpu raster.
// This is the end-to-end check for the GPU-direct raster path: scene
// encoding, the Encoding ABI transport across cdylibs, and the shared-
// device render all have to work for the readback to match.
//
// Skips when no adapter/lib is available (CPU-only CI leg);
// DD_REQUIRE_GPU=1 turns the skip into a failure.
import { describe, expect, it } from "bun:test";

import type { WgpuDevice } from "@downdraft/platform-native/gpu/wgpu-device";
import { OsrDoc, loadOsrLib, registerOsrResource } from "./native-osr-ffi";

const W = 320;
const H = 200;

const html = (generation: number) => `<html><body style="margin:0; background:#18242f; user-select:none;">
  <div style="position:absolute;left:16px;top:16px;width:120px;height:64px;background:#0366d6;border-radius:10px;color:#fff;font-size:16px">VGPU</div>
  <div style="position:absolute;left:48px;top:96px;width:150px;height:56px;background:#dd3355;border:4px solid #22cc88">B</div>
  <div style="position:absolute;left:190px;top:30px;width:80px;height:80px;background:linear-gradient(#ffaa00,#ff0066)"></div>
  <div style="position:absolute;left:0;top:0;opacity:0">${generation}</div>
</body></html>`;
const HTML = html(0);

const IMAGE_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 16, 0, 0, 0, 16, 8, 6, 0, 0, 0, 31, 243, 255, 97,
  0, 0, 0, 37, 73, 68, 65, 84, 120, 156, 99, 100, 184, 19, 240, 159, 129,
  2, 192, 68, 137, 230, 81, 3, 32, 128, 137, 129, 66, 192, 52, 106, 0,
  195, 104, 24, 48, 80, 30, 6, 0, 13, 163, 2, 75, 29, 115, 88, 232, 0,
  0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);
const atlasImageHtml = (generation: number) => `<html><body style="margin:0;background:#18242f"><!--${generation}--><img src="ui://vello-test/image.png" style="position:absolute;left:16px;top:16px;width:24px;height:24px"></body></html>`;
const atlasSolidHtml = `<html><body style="margin:0;background:#18242f"><div style="position:absolute;left:80px;top:16px;width:24px;height:24px;background:#123456"></div></body></html>`;

async function tryBootGpu() {
  const { installGPU } = await import("@downdraft/platform-native/gpu/install");
  installGPU();
  const gpu = (globalThis as Record<string, any>).navigator.gpu as GPU;
  const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;
  const { computeDeviceDescriptor } = await import("@downdraft/platform-native/gpu/device-request");
  const device = await adapter.requestDevice(
    computeDeviceDescriptor(adapter as never),
  );
  return { adapter, device };
}

describe.skipIf(!loadOsrLib())("osr vello gpu raster", () => {
  it("encodes + shades a scene on the shared device, matching the CPU raster", async () => {
    if (!OsrDoc.caps.velloGpu) {
      console.log("  (skip) OSR cdylib lacks dd_osr_frame_vello");
      return;
    }
    const ctx = await tryBootGpu().catch(() => null);
    if (!ctx) {
      if (process.env.DD_REQUIRE_GPU === "1") {
        throw new Error("DD_REQUIRE_GPU=1 but no wgpu adapter was available");
      }
      console.log("  (skip) no wgpu adapter — native lib or GPU driver unavailable");
      return;
    }
    const { device } = ctx;
    const { loadWgpuVello } = await import("@downdraft/platform-native/gpu/wgpu-ffi");
    const shim = loadWgpuVello();
    if (!shim) {
      console.log("  (skip) platform lib lacks wgpu_shim_vello_render");
      return;
    }

    const target = device.createTexture({
      size: { width: W, height: H },
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST,
    }) as unknown as GPUTexture & { ptr: number | bigint };

    // Two identical docs — one CPU-rastered for the reference frame, one
    // encoded for the GPU render.
    const cpuDoc = OsrDoc.create(W, H, 1, HTML);
    const gpuDoc = OsrDoc.create(W, H, 1, HTML);
    expect(cpuDoc).not.toBeNull();
    expect(gpuDoc).not.toBeNull();

    const cpu = cpuDoc!.frame();
    expect(cpu).not.toBeNull();
    expect(cpu!.length).toBe(W * H * 4);

    const enc = gpuDoc!.frameVello();
    expect(enc).not.toBe(0);
    expect(enc).not.toBe(0n);
    const abi = gpuDoc!.velloEncAbi();
    expect(abi).not.toBe(0n);
    // The platform must expose the fingerprinted handoff and agree with the
    // producer exactly. The pre-fingerprint size/alignment-only handshake
    // could pass while nested repr(Rust) glyph-run layouts differed, then
    // segfault cloning the font Arc inside Encoding::append.
    expect(BigInt(shim.wgpu_shim_vello_encoding_abi())).toBe(abi);

    // Exercise repeated synchronous encode→render handoffs, not just the
    // first frame: the crash this regresses happened while appending a
    // glyph-run Encoding whose nested Arc/layout fields were interpreted
    // through a stale cdylib's ABI. Invisible text keeps the visible scene
    // stable for the CPU comparison below while forcing a fresh encode.
    for (let generation = 0; generation < 12; generation++) {
      if (generation > 0) expect(gpuDoc!.setHtml(html(generation))).toBe(true);
      const generationEnc = generation === 0 ? enc : gpuDoc!.frameVello();
      expect(generationEnc).not.toBe(0);
      expect(generationEnc).not.toBe(0n);
      const rc = shim.wgpu_shim_vello_render(
        (device as unknown as WgpuDevice).ptr,
        target.ptr,
        generationEnc,
        abi,
        W,
        H,
        0,
      );
      expect(rc).toBe(0);
    }

    // Read the shaded texture back.
    const bytesPerRow = Math.ceil((W * 4) / 256) * 256;
    const readback = device.createBuffer({
      size: bytesPerRow * H,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture: target },
      { buffer: readback, bytesPerRow },
      { width: W, height: H },
    );
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const gpu = new Uint8Array(readback.getMappedRange()).slice();
    readback.unmap();

    // CPU (vello_cpu) and GPU (vello) are different rasterizers — AA edge
    // pixels legitimately differ, but the content must match structurally:
    // no pixels may differ by a large delta anywhere.
    let bigDiffs = 0;
    let maxDelta = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const ci = (y * W + x) * 4;
        const gi = y * bytesPerRow + x * 4;
        for (let c = 0; c < 4; c++) {
          const d = Math.abs(cpu![ci + c] - gpu[gi + c]);
          if (d > maxDelta) maxDelta = d;
        }
        let m = 0;
        for (let c = 0; c < 4; c++) m = Math.max(m, Math.abs(cpu![ci + c] - gpu[gi + c]));
        if (m > 32) bigDiffs++;
      }
    }
    // Flat fills dominate the scene — they must be exact or nearly so;
    // large deltas only legitimately appear on AA fringes.
    expect(bigDiffs).toBeLessThan(W * H * 0.005);

    // Sanity anchors: flat bg, the blue div's center, the red div's center.
    const bg = (y: number, x: number) => gpu.slice(y * bytesPerRow + x * 4, y * bytesPerRow + x * 4 + 4);
    expect(bg(190, 300)[2]).toBeGreaterThan(bg(190, 300)[0]); // dark-blue-ish page bg
    expect(bg(40, 60)[2]).toBeGreaterThan(150); // #0366d6 → strong blue
    expect(bg(120, 90)[0]).toBeGreaterThan(150); // #dd3355 → strong red

    // The doc stays deliverable: a follow-up CPU frame after GPU rasters
    // heals the stale-reference bookkeeping (sab_valid/damage reset).
    const cpu2 = cpuDoc!.frame();
    expect(cpu2 === null || cpu2.length === W * H * 4).toBe(true);

    cpuDoc!.destroy();
    gpuDoc!.destroy();
  });

  it("writes premultiplied alpha suitable for html-ui panel compositing", async () => {
    if (!OsrDoc.caps.velloGpu) {
      console.log("  (skip) OSR cdylib lacks dd_osr_frame_vello");
      return;
    }
    const ctx = await tryBootGpu().catch(() => null);
    if (!ctx) {
      if (process.env.DD_REQUIRE_GPU === "1") {
        throw new Error("DD_REQUIRE_GPU=1 but no wgpu adapter was available");
      }
      console.log("  (skip) no wgpu adapter — native lib or GPU driver unavailable");
      return;
    }
    const { device } = ctx;
    const { loadWgpuVello } = await import("@downdraft/platform-native/gpu/wgpu-ffi");
    const shim = loadWgpuVello();
    if (!shim) {
      console.log("  (skip) platform lib lacks wgpu_shim_vello_render");
      return;
    }

    const alphaHtml = `<html><body style="margin:0;background:transparent;color:#fff;font:20px sans-serif"><div style="position:absolute;left:16px;top:16px">Alpha edge</div></body></html>`;
    const target = device.createTexture({
      size: { width: W, height: H },
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST,
    }) as unknown as GPUTexture & { ptr: number | bigint };
    const doc = OsrDoc.create(W, H, 1, alphaHtml);
    expect(doc).not.toBeNull();
    const enc = doc!.frameVello();
    expect(enc).not.toBe(0);
    expect(enc).not.toBe(0n);
    const rc = shim.wgpu_shim_vello_render(
      (device as unknown as WgpuDevice).ptr,
      target.ptr,
      enc,
      doc!.velloEncAbi(),
      W,
      H,
      0,
    );
    expect(rc).toBe(0);

    const bytesPerRow = Math.ceil((W * 4) / 256) * 256;
    const readback = device.createBuffer({
      size: bytesPerRow * H,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture: target },
      { buffer: readback, bytesPerRow },
      { width: W, height: H },
    );
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const gpu = new Uint8Array(readback.getMappedRange()).slice();
    readback.unmap();

    // Panel textures are sampled with linear filtering and composited as
    // premultiplied alpha. Upstream vello's straight-alpha store amplified
    // edge RGB (and even left RGB residue in fully transparent texels), which
    // that pipeline displayed as opaque ghosting/striping. Quantized premul
    // bytes may exceed alpha by at most one rounding step.
    let partial = 0;
    let violations = 0;
    let transparentRgbMax = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * bytesPerRow + x * 4;
        const rgb = Math.max(gpu[i], gpu[i + 1], gpu[i + 2]);
        const a = gpu[i + 3];
        if (a > 0 && a < 255) partial++;
        if (a === 0 && rgb > transparentRgbMax) transparentRgbMax = rgb;
        if (rgb > a + 1) violations++;
      }
    }
    expect(partial).toBeGreaterThan(20);
    expect(violations).toBe(0);
    expect(transparentRgbMax).toBe(0);

    doc!.destroy();
  });

  it("keeps raster images resident across an image-free render", async () => {
    if (!OsrDoc.caps.velloGpu) {
      console.log("  (skip) OSR cdylib lacks dd_osr_frame_vello");
      return;
    }
    const ctx = await tryBootGpu().catch(() => null);
    if (!ctx) {
      if (process.env.DD_REQUIRE_GPU === "1") {
        throw new Error("DD_REQUIRE_GPU=1 but no wgpu adapter was available");
      }
      console.log("  (skip) no wgpu adapter — native lib or GPU driver unavailable");
      return;
    }
    const { device } = ctx;
    const { loadWgpuVello } = await import("@downdraft/platform-native/gpu/wgpu-ffi");
    const shim = loadWgpuVello();
    if (!shim) {
      console.log("  (skip) platform lib lacks wgpu_shim_vello_render");
      return;
    }
    expect(registerOsrResource("ui://vello-test/image.png", IMAGE_PNG)).toBe(true);

    const target = device.createTexture({
      size: { width: W, height: H },
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST,
    }) as unknown as GPUTexture & { ptr: number | bigint };
    const imageDoc = OsrDoc.create(W, H, 1, atlasImageHtml(0));
    const solidDoc = OsrDoc.create(W, H, 1, atlasSolidHtml);
    expect(imageDoc).not.toBeNull();
    expect(solidDoc).not.toBeNull();
    const render = (doc: NonNullable<typeof imageDoc>) => {
      const enc = doc.frameVello();
      expect(enc).not.toBe(0);
      expect(enc).not.toBe(0n);
      const rc = shim.wgpu_shim_vello_render(
        (device as unknown as WgpuDevice).ptr,
        target.ptr,
        enc,
        doc.velloEncAbi(),
        W,
        H,
        0,
      );
      expect(rc).toBe(0);
    };

    // The renderer and resolver are shared per device. The solid document
    // has no image/gradient/glyph patches, so before linebender/vello#2090
    // its resolve replaced the populated image atlas with a blank 1x1 one
    // while the resolver still treated this image as resident. The next
    // image frame then sampled never-uploaded atlas texels and the image
    // rendered transparent. html-ui panels interleave in exactly this way,
    // so a raster icon can disappear when a later hover repaints its panel.
    render(imageDoc!);
    render(solidDoc!);
    expect(imageDoc!.setHtml(atlasImageHtml(1))).toBe(true);
    render(imageDoc!);

    const bytesPerRow = Math.ceil((W * 4) / 256) * 256;
    const readback = device.createBuffer({
      size: bytesPerRow * H,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture: target },
      { buffer: readback, bytesPerRow },
      { width: W, height: H },
    );
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const gpu = new Uint8Array(readback.getMappedRange()).slice();
    readback.unmap();
    const i = 28 * bytesPerRow + 28 * 4;
    expect(gpu[i + 1]).toBeGreaterThan(150); // bright-green test PNG, not the dark page bg
    expect(gpu[i + 1]).toBeGreaterThan(gpu[i] + 80);

    imageDoc!.destroy();
    solidDoc!.destroy();
  });
})
