import { type Mat4 } from "wgpu-matrix";
import type { RngFn } from "../math/rng";
import type { GraphRenderContext } from "../index";
import { ParticleComputePass } from "./compute-pass";
import { createParticleEmitter, type EmitterShape, type ParticleEmitterData } from "./emitter";
import type { ParticleGPUData } from "./particle-data";
import { ParticleRenderPass } from "./render-pass";
import { ParticleSimulator } from "./simulator";

export interface ParticleSystemConfig {
  maxParticlesPerEmitter: number;
  useGPUCompute: boolean;
  surfaceFormat: GPUTextureFormat;
  /** Optional deterministic randomness source for CPU emission and GPU seeds. */
  rng?: RngFn;
}

export const DEFAULT_PARTICLE_CONFIG: ParticleSystemConfig = {
  maxParticlesPerEmitter: 10000,
  useGPUCompute: true,
  surfaceFormat: "rgba16float",
};

interface EmitterEntry {
  id: number;
  data: ParticleEmitterData;
  gpuData?: ParticleGPUData;
  simulator?: ParticleSimulator;
  emissionAccumulator: number;
}

const SHAPE_TYPE_CODES: Record<EmitterShape, number> = {
  point: 0,
  sphere: 1,
  box: 2,
  cone: 3,
  disc: 4,
};

function shapeTypeCode(shape: ParticleEmitterData["shape"]): number {
  const type = typeof shape === "string" ? shape : shape?.type ?? "point";
  return SHAPE_TYPE_CODES[type] ?? 0;
}

let nextEmitterId = 0;
const MAX_EMITTER_ID = 0x7fffffff;

export class ParticleSystem {
  private fallbackSimulator: ParticleSimulator;
  private renderPass: ParticleRenderPass | null = null;
  private computePasses: Map<number, ParticleComputePass> = new Map();
  private emitters: Map<number, EmitterEntry> = new Map();
  private config: ParticleSystemConfig;
  private device: GPUDevice | null = null;

  constructor(config: Partial<ParticleSystemConfig> = {}) {
    this.config = { ...DEFAULT_PARTICLE_CONFIG, ...config };
    this.fallbackSimulator = new ParticleSimulator(createParticleEmitter({ emissionRate: 0 }), {
      maxParticlesPerEmitter: this.config.maxParticlesPerEmitter,
      rng: this.config.rng,
    });
  }

  prepare(device: GPUDevice): void {
    this.device = device;
    this.renderPass = new ParticleRenderPass(this.config.surfaceFormat, this.config.maxParticlesPerEmitter);
    this.renderPass.prepare(device);
    if (this.config.useGPUCompute) {
      for (const [id, entry] of this.emitters.entries()) {
        if (!this.computePasses.has(id)) this.createComputePass(id, entry.data);
      }
    }
  }

  private createComputePass(id: number, emitterData: ParticleEmitterData): void {
    if (!this.device) return;
    const compute = new ParticleComputePass(emitterData.maxParticles, this.config.rng);
    compute.prepare(this.device);
    this.computePasses.set(id, compute);
  }

  registerEmitter(emitterData: ParticleEmitterData): number {
    const id = nextEmitterId;
    nextEmitterId = (nextEmitterId + 1) % MAX_EMITTER_ID;
    const entry: EmitterEntry = { id, data: emitterData, emissionAccumulator: 0 };
    if (!this.config.useGPUCompute) {
      entry.simulator = new ParticleSimulator(emitterData, {
        maxParticlesPerEmitter: this.config.maxParticlesPerEmitter,
        rng: this.config.rng,
      });
    }
    this.emitters.set(id, entry);

    if (this.config.useGPUCompute && this.device) {
      this.createComputePass(id, emitterData);
    }

    return id;
  }

  unregisterEmitter(id: number): void {
    const entry = this.emitters.get(id);
    entry?.simulator?.dispose();
    this.emitters.delete(id);
    const compute = this.computePasses.get(id);
    if (compute) {
      compute.destroy();
      this.computePasses.delete(id);
    }
  }

  updateEmitter(id: number, data: Partial<ParticleEmitterData>): void {
    const entry = this.emitters.get(id);
    if (entry) {
      Object.assign(entry.data, data);
    }
  }

  getEmitter(id: number): ParticleEmitterData | undefined {
    return this.emitters.get(id)?.data;
  }

  update(dt: number): void {
    for (const [id, entry] of this.emitters.entries()) {
      if (!entry.data.active) {
        entry.emissionAccumulator = 0;
        continue;
      }

      if (this.config.useGPUCompute && this.device) {
        const compute = this.computePasses.get(id);
        if (compute) {
          entry.emissionAccumulator += entry.data.emissionRate * dt;
          const emitCount = Math.floor(entry.emissionAccumulator);
          entry.emissionAccumulator -= emitCount;
          entry.data.emitted += compute.emit({
            deltaTime: dt,
            emitCount,
            emissionRate: entry.data.emissionRate,
            speed: entry.data.speed,
            speedVariance: entry.data.speedVariance,
            lifetime: entry.data.lifetime,
            lifetimeVariance: entry.data.lifetimeVariance,
            startSize: entry.data.startSize,
            sizeVariance: entry.data.sizeVariance,
            startColor: entry.data.startColor,
            angularVelocity: entry.data.angularVelocity,
            angularVelocityVariance: entry.data.angularVelocityVariance,
            emitterPos: entry.data.position,
            emitterDir: entry.data.direction,
            shapeType: shapeTypeCode(entry.data.shape),
            shapeSize: entry.data.shape?.size ?? entry.data.shapeSize ?? [0, 0, 0],
          });

          compute.update({
            deltaTime: dt,
            gravity: entry.data.gravity,
            drag: entry.data.drag,
            maxParticles: entry.data.maxParticles,
            emissionRate: entry.data.emissionRate,
            speed: entry.data.speed,
            speedVariance: entry.data.speedVariance,
            lifetime: entry.data.lifetime,
            lifetimeVariance: entry.data.lifetimeVariance,
            startSize: entry.data.startSize,
            endSize: entry.data.endSize,
            sizeVariance: entry.data.sizeVariance,
            startColor: entry.data.startColor,
            endColor: entry.data.endColor,
            angularVelocity: entry.data.angularVelocity,
            angularVelocityVariance: entry.data.angularVelocityVariance,
            emitterPos: entry.data.position,
            emitterDir: entry.data.direction,
          });
        }
      } else {
        entry.simulator ??= new ParticleSimulator(entry.data, {
          maxParticlesPerEmitter: this.config.maxParticlesPerEmitter,
          rng: this.config.rng,
        });
        entry.gpuData = entry.simulator.update(dt);
      }

      entry.data.elapsed += dt;
    }
  }

  render(ctx: GraphRenderContext, viewProj: Mat4, cameraPos: [number, number, number]): void {
    if (!this.renderPass) return;

    this.renderPass.setCamera(viewProj, cameraPos);

    for (const [, entry] of this.emitters.entries()) {
      if (this.config.useGPUCompute) {
        const compute = this.computePasses.get(entry.id);
        const renderBuffer = compute?.getRenderBuffer();
        if (compute && renderBuffer) {
          this.renderPass.renderGpuInstances(
            ctx,
            renderBuffer,
            Math.min(entry.data.maxParticles, compute.getMaxParticles()),
            entry.data.blendAdditive,
          );
        }
      } else if (entry.gpuData) {
        this.renderPass.renderInstances(ctx, entry.gpuData, entry.data.maxParticles, entry.data.blendAdditive);
      }
    }
  }

  getRenderPass(): ParticleRenderPass | null {
    return this.renderPass;
  }

  getSimulator(): ParticleSimulator {
    for (const entry of this.emitters.values()) {
      if (entry.simulator) return entry.simulator;
    }
    return this.fallbackSimulator;
  }

  getEmitterSimulator(id: number): ParticleSimulator | undefined {
    return this.emitters.get(id)?.simulator;
  }

  getEmitterCount(): number {
    return this.emitters.size;
  }

  setTexture(texture: GPUTexture): void {
    this.renderPass?.setTexture(texture);
  }

  destroy(): void {
    for (const [, compute] of this.computePasses.entries()) {
      compute.destroy();
    }
    this.computePasses.clear();
    this.renderPass?.destroy();
    this.renderPass = null;
    for (const [, entry] of this.emitters.entries()) {
      entry.simulator?.dispose();
    }
    this.fallbackSimulator.disposeAll();
    this.emitters.clear();
  }
}
