// Real-device coverage for the GPU particle compute → render-buffer handoff.
// Skips on hosts without a native adapter; DD_REQUIRE_GPU=1 makes the skip fatal.

import { describe, expect, it } from "bun:test";
import { mulberry32 } from "../math/rng";
import { pipelinePool } from "../render/pipeline-pool";
import { ParticleComputePass } from "./compute-pass";

const globals = globalThis as unknown as Record<string, unknown>;
globals.GPUBufferUsage ??= {
  MAP_READ: 0x1, MAP_WRITE: 0x2, COPY_SRC: 0x4, COPY_DST: 0x8, INDEX: 0x10,
  VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80, INDIRECT: 0x100, QUERY_RESOLVE: 0x200,
};

async function tryCreateDevice(): Promise<GPUDevice | null> {
  const { wgpu } = await import("@downdraft/platform-native/gpu/wgpu-ffi");
  const { queryNativeFeatures, serializeRequiredFeatures, serializeRequiredLimits } = await import(
    "@downdraft/platform-native/gpu/limits"
  );
  const { computeDeviceDescriptor } = await import("@downdraft/platform-native/gpu/device-request");
  const { WgpuDevice } = await import("@downdraft/platform-native/gpu/wgpu-device");

  const instance = wgpu.wgpu_shim_create_instance() as unknown as number;
  const adapterPtr = wgpu.wgpu_shim_request_adapter(instance, 0) as unknown as number;
  if (!adapterPtr) return null;
  const features = queryNativeFeatures(adapterPtr, false);
  const has = (feature: string) => (features as unknown as { has(feature: string): boolean }).has(feature);
  const desc = computeDeviceDescriptor({ features: { has }, limits: {} } as never);
  const wireFeatures = serializeRequiredFeatures(desc.requiredFeatures as unknown as string[]);
  const wireLimits = serializeRequiredLimits(desc.requiredLimits as Record<string, number>);
  const devicePtr = wgpu.wgpu_shim_request_device(
    adapterPtr,
    wireLimits as unknown as number,
    wireLimits.length / 3,
    wireFeatures as unknown as number,
    wireFeatures.length,
  ) as unknown as number;
  if (!devicePtr) return null;
  return new WgpuDevice(devicePtr, instance) as unknown as GPUDevice;
}

function updateParams(deltaTime = 0.016) {
  return {
    deltaTime,
    gravity: [0, 0, 0] as [number, number, number],
    drag: 0,
    maxParticles: 8,
    emissionRate: 0,
    speed: 0,
    speedVariance: 0,
    lifetime: 10,
    lifetimeVariance: 0,
    startSize: 1,
    endSize: 1,
    sizeVariance: 0,
    startColor: [1, 0.5, 0.25, 1] as [number, number, number, number],
    endColor: [1, 0.5, 0.25, 1] as [number, number, number, number],
    angularVelocity: 0,
    angularVelocityVariance: 0,
    emitterPos: [1, 2, 3] as [number, number, number],
    emitterDir: [0, 1, 0] as [number, number, number],
  };
}

describe("ParticleComputePass — real device", () => {
  it("emits and integrates directly into the packed vertex-instance buffer", async () => {
    let device: GPUDevice | null = null;
    try {
      device = await tryCreateDevice();
    } catch {
      /* no adapter */
    }
    if (!device) {
      if ((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.DD_REQUIRE_GPU === "1") {
        throw new Error("DD_REQUIRE_GPU=1 but no native adapter available");
      }
      return;
    }

    const compute = new ParticleComputePass(8, mulberry32(123));
    compute.prepare(device);
    await pipelinePool(device).whenSettled();

    const emitted = compute.emit({
      ...updateParams(),
      emitCount: 4,
      shapeType: 0,
      shapeSize: [0, 0, 0],
    });
    expect(emitted).toBe(4);
    compute.update(updateParams());

    const readback = device.createBuffer({
      size: 8 * 48,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(compute.getRenderBuffer()!, 0, readback, 0, 8 * 48);
    device.queue.submit([encoder.finish()]);

    await readback.mapAsync(0x1);
    const floats = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();

    // Instance layout: xyz position, rgba color, size, rotation, 3 padding floats.
    expect(floats[0]).toBeCloseTo(1, 5);
    expect(floats[1]).toBeCloseTo(2, 5);
    expect(floats[2]).toBeCloseTo(3, 5);
    expect(floats[3]).toBeCloseTo(1, 5);
    expect(floats[4]).toBeCloseTo(0.5, 5);
    expect(floats[5]).toBeCloseTo(0.25, 5);
    expect(floats[6]).toBeCloseTo(1, 5);
    expect(floats[7]).toBeCloseTo(1, 5);
    expect(Number.isFinite(floats[8])).toBe(true);

    // Four particles emitted; the fifth slot remains a zero-sized dead instance.
    const fifth = floats.slice(4 * 12, 5 * 12);
    expect(Array.from(fifth).every((v) => v === 0)).toBe(true);

    compute.destroy();
    readback.destroy();
  });
});
