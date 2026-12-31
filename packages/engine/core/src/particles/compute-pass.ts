import type { StructView, WgslStruct } from "@downdraft/engine/shader-graph";
import { f32, u32, vec3f, vec4f, wgsl } from "@downdraft/engine/shader-graph";
import type { RngFn } from "../math/rng";
import type { GraphRenderContext } from "../index";
import { RenderPass } from "../index";
import { pipelinePool } from "../render/pipeline-pool";
import { createValidatedShaderModule } from "../render/shader-validator";

// ─── Uniform structs (single source of truth for layout) ───────────────────
const SimParamsStruct: WgslStruct = wgsl.struct("SimParams", {
  deltaTime: f32,
  gravity: vec3f,
  drag: f32,
  emitCount: u32,
  maxParticles: u32,
  emissionRate: f32,
  speed: f32,
  speedVariance: f32,
  lifetime: f32,
  lifetimeVariance: f32,
  startSize: f32,
  endSize: f32,
  sizeVariance: f32,
  startColor: vec4f,
  endColor: vec4f,
  angularVelocity: f32,
  angularVelocityVariance: f32,
  emitterPos: vec3f,
  emitterDir: vec3f,
  seed: u32,
});

const EmitParamsStruct: WgslStruct = wgsl.struct("EmitParams", {
  emitCount: u32,
  maxParticles: u32,
  speed: f32,
  speedVariance: f32,
  lifetime: f32,
  lifetimeVariance: f32,
  startSize: f32,
  sizeVariance: f32,
  startColor: vec4f,
  emitterPos: vec3f,
  emitterDir: vec3f,
  angularVelocity: f32,
  angularVelocityVariance: f32,
  seed: u32,
  shapeType: u32,
  shapeSize: vec3f,
});

const PARTICLE_COMPUTE_SHADER = `
struct Particle {
  position: vec3<f32>,
  angularVelocity: f32,
  velocity: vec3<f32>,
  sizeOffset: f32,
  color: vec4<f32>,
  size: f32,
  lifetime: f32,
  maxLifetime: f32,
  rotation: f32,
};

${SimParamsStruct.wgsl}

struct Counter {
  cursor: u32,
  activeCount: u32,
};

@group(0) @binding(0) var<storage, read_write> particles: array<Particle>;
@group(0) @binding(1) var<uniform> params: SimParams;
@group(0) @binding(2) var<storage, read_write> counter: Counter;
@group(0) @binding(3) var<storage, read_write> renderData: array<f32>;

fn writeRenderParticle(pi: u32, position: vec3<f32>, color: vec4<f32>, size: f32, rotation: f32) {
  let base = pi * 12u;
  renderData[base + 0u] = position.x;
  renderData[base + 1u] = position.y;
  renderData[base + 2u] = position.z;
  renderData[base + 3u] = color.r;
  renderData[base + 4u] = color.g;
  renderData[base + 5u] = color.b;
  renderData[base + 6u] = color.a;
  renderData[base + 7u] = size;
  renderData[base + 8u] = rotation;
  renderData[base + 9u] = 0.0;
  renderData[base + 10u] = 0.0;
  renderData[base + 11u] = 0.0;
}

fn hash(seed: ptr<function, u32>) -> f32 {
  *seed = *seed * 1103515245u + 12345u;
  return f32(*seed) / 4294967296.0;
}

fn randRange(seed: ptr<function, u32>, min: f32, max: f32) -> f32 {
  return min + hash(seed) * (max - min);
}

@compute @workgroup_size(64)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= params.maxParticles) { return; }

  // Update existing particles
  if (particles[idx].lifetime > 0.0) {
    // Apply gravity
    particles[idx].velocity += params.gravity * params.deltaTime;

    // Apply drag
    let dragFactor = exp(-params.drag * params.deltaTime);
    particles[idx].velocity *= dragFactor;

    // Update position
    particles[idx].position += particles[idx].velocity * params.deltaTime;

    // Update rotation
    particles[idx].rotation += particles[idx].angularVelocity * params.deltaTime;

    // Decrease lifetime
    particles[idx].lifetime -= params.deltaTime;

    if (particles[idx].lifetime <= 0.0) {
      particles[idx].lifetime = 0.0;
      particles[idx].size = 0.0;
      writeRenderParticle(idx, particles[idx].position, particles[idx].color, 0.0, particles[idx].rotation);
      return;
    }

    // Interpolate color and size
    let t = 1.0 - particles[idx].lifetime / particles[idx].maxLifetime;
    particles[idx].color = mix(params.startColor, params.endColor, t);
    particles[idx].size = mix(params.startSize, params.endSize, t) + particles[idx].sizeOffset;
    writeRenderParticle(idx, particles[idx].position, particles[idx].color, particles[idx].size, particles[idx].rotation);
  }
}
`;

const PARTICLE_COMPUTE_EMIT_SHADER = `
struct Particle {
  position: vec3<f32>,
  angularVelocity: f32,
  velocity: vec3<f32>,
  sizeOffset: f32,
  color: vec4<f32>,
  size: f32,
  lifetime: f32,
  maxLifetime: f32,
  rotation: f32,
};

${EmitParamsStruct.wgsl}

struct Counter {
  cursor: atomic<u32>,
  activeCount: u32,
};

@group(0) @binding(0) var<storage, read_write> particles: array<Particle>;
@group(0) @binding(1) var<uniform> params: EmitParams;
@group(0) @binding(2) var<storage, read_write> counter: Counter;
@group(0) @binding(3) var<storage, read_write> renderData: array<f32>;

fn writeRenderParticle(pi: u32, position: vec3<f32>, color: vec4<f32>, size: f32, rotation: f32) {
  let base = pi * 12u;
  renderData[base + 0u] = position.x;
  renderData[base + 1u] = position.y;
  renderData[base + 2u] = position.z;
  renderData[base + 3u] = color.r;
  renderData[base + 4u] = color.g;
  renderData[base + 5u] = color.b;
  renderData[base + 6u] = color.a;
  renderData[base + 7u] = size;
  renderData[base + 8u] = rotation;
  renderData[base + 9u] = 0.0;
  renderData[base + 10u] = 0.0;
  renderData[base + 11u] = 0.0;
}

fn hash(seed: ptr<function, u32>) -> f32 {
  *seed = *seed * 1103515245u + 12345u;
  return f32(*seed) / 4294967296.0;
}

fn randRange(seed: ptr<function, u32>, min: f32, max: f32) -> f32 {
  return min + hash(seed) * (max - min);
}

fn normalizeOrUp(v: vec3<f32>) -> vec3<f32> {
  let len = length(v);
  if (len < 0.0000001) { return vec3<f32>(0.0, 1.0, 0.0); }
  return v / len;
}

fn sampleShapeOffset(shapeType: u32, shapeSize: vec3<f32>, seed: ptr<function, u32>) -> vec3<f32> {
  if (shapeType == 1u) {
    // sphere — radius in shapeSize.x, uniformly distributed through the volume
    let theta = hash(seed) * 6.2831853;
    let phi = acos(clamp(hash(seed) * 2.0 - 1.0, -1.0, 1.0));
    let r = shapeSize.x * pow(hash(seed), 0.3333333);
    return vec3<f32>(
      r * sin(phi) * cos(theta),
      r * sin(phi) * sin(theta),
      r * cos(phi),
    );
  }
  if (shapeType == 2u) {
    // box
    return vec3<f32>(
      randRange(seed, -shapeSize.x, shapeSize.x),
      randRange(seed, -shapeSize.y, shapeSize.y),
      randRange(seed, -shapeSize.z, shapeSize.z),
    );
  }
  if (shapeType == 3u || shapeType == 4u) {
    // cone/disc emission footprint — radius in shapeSize.x in the XZ plane
    let angle = hash(seed) * 6.2831853;
    let r = shapeSize.x * sqrt(hash(seed));
    return vec3<f32>(r * cos(angle), 0.0, r * sin(angle));
  }
  return vec3<f32>(0.0, 0.0, 0.0);
}

fn sampleConeDirection(dir: vec3<f32>, angle: f32, seed: ptr<function, u32>) -> vec3<f32> {
  let n = normalizeOrUp(dir);
  var up = vec3<f32>(0.0, 1.0, 0.0);
  if (abs(n.y) >= 0.99) { up = vec3<f32>(1.0, 0.0, 0.0); }
  let tangent = normalizeOrUp(cross(up, n));
  let bitangent = cross(n, tangent);

  let cosAngle = cos(angle);
  let phi = hash(seed) * 6.2831853;
  let theta = acos(randRange(seed, cosAngle, 1.0));
  let sinTheta = sin(theta);
  return normalizeOrUp(
    n * cos(theta) +
    tangent * (sinTheta * cos(phi)) +
    bitangent * (sinTheta * sin(phi)
  ));
}

@compute @workgroup_size(64)
fn cs_emit(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= params.emitCount) { return; }

  let cursor = atomicAdd(&counter.cursor, 1u) % params.maxParticles;
  let pi = cursor;

  var seed = params.seed + idx * 7919u;

  let speed = params.speed + randRange(&seed, -params.speedVariance, params.speedVariance);
  let life = params.lifetime + randRange(&seed, -params.lifetimeVariance, params.lifetimeVariance);
  let sizeOffset = randRange(&seed, -params.sizeVariance, params.sizeVariance);
  let sz = params.startSize + sizeOffset;
  let shapeOffset = sampleShapeOffset(params.shapeType, params.shapeSize, &seed);

  var dir: vec3<f32>;
  if (params.shapeType == 3u) {
    dir = sampleConeDirection(params.emitterDir, 0.5235988, &seed);
  } else if (params.shapeType == 1u) {
    dir = normalizeOrUp(shapeOffset);
  } else {
    dir = normalizeOrUp(params.emitterDir + vec3<f32>(
      randRange(&seed, -0.2, 0.2),
      randRange(&seed, -0.2, 0.2),
      randRange(&seed, -0.2, 0.2),
    ));
  }

  particles[pi].position = params.emitterPos + shapeOffset;
  particles[pi].angularVelocity = params.angularVelocity + randRange(&seed, -params.angularVelocityVariance, params.angularVelocityVariance);
  particles[pi].velocity = dir * speed;
  particles[pi].sizeOffset = sizeOffset;
  particles[pi].color = params.startColor;
  particles[pi].size = sz;
  particles[pi].lifetime = life;
  particles[pi].maxLifetime = life;
  particles[pi].rotation = hash(&seed) * 6.2831853;
  writeRenderParticle(pi, particles[pi].position, particles[pi].color, particles[pi].size, particles[pi].rotation);
}
`;

export interface ParticleComputeParams {
  deltaTime: number;
  gravity: [number, number, number];
  drag: number;
  maxParticles: number;
  emissionRate: number;
  speed: number;
  speedVariance: number;
  lifetime: number;
  lifetimeVariance: number;
  startSize: number;
  endSize: number;
  sizeVariance: number;
  startColor: [number, number, number, number];
  endColor: [number, number, number, number];
  angularVelocity: number;
  angularVelocityVariance: number;
  emitterPos: [number, number, number];
  emitterDir: [number, number, number];
  /** Emission-shape override used by emit(); 0 point, 1 sphere, 2 box, 3 cone, 4 disc. */
  shapeType?: number;
  shapeSize?: [number, number, number];
  /** Explicit integer emission count. When omitted emit() derives one from emissionRate × deltaTime. */
  emitCount?: number;
}

export class ParticleComputePass extends RenderPass {
  name = "particle-compute";
  private device: GPUDevice | null = null;
  private updatePipeline: GPUComputePipeline | null = null;
  private emitPipeline: GPUComputePipeline | null = null;
  private updateShader: GPUShaderModule | null = null;
  private emitShader: GPUShaderModule | null = null;
  private particleBuffer: GPUBuffer | null = null;
  private renderBuffer: GPUBuffer | null = null;
  private paramBuffer: GPUBuffer | null = null;
  private emitParamBuffer: GPUBuffer | null = null;
  private counterBuffer: GPUBuffer | null = null;
  private maxParticles: number;
  private bindGroup: GPUBindGroup | null = null;
  private emitBindGroup: GPUBindGroup | null = null;
  private _paramView: StructView | null = null;
  private _paramBuf: Float32Array | null = null;
  private _emitView: StructView | null = null;
  private _emitBuf: Float32Array | null = null;

  private rng: RngFn;

  constructor(maxParticles: number = 10000, rng: RngFn = Math.random) {
    super();
    this.maxParticles = maxParticles;
    this.rng = rng;
  }

  private nextSeed(): number {
    return Math.floor(this.rng() * 0xFFFFFFFF);
  }

  prepare(device: GPUDevice): void {
    this.device = device;
    this.updateShader = createValidatedShaderModule(device, { code: PARTICLE_COMPUTE_SHADER, label: "ParticleComputePass.update" });
    this.emitShader = createValidatedShaderModule(device, { code: PARTICLE_COMPUTE_EMIT_SHADER, label: "ParticleComputePass.emit" });

    // Kick both compiles on the async pool — emit()/update() retry
    // acquisition and skip while pending.
    this.ensurePipelines();

    // WGSL lays the sim Particle struct out at 64 bytes per element because
    // vec3 members have 16-byte alignment. The render-side copy is a tightly
    // packed 48-byte instance instead, matching ParticleRenderPass's vertex layout.
    const particleSize = 64;
    this.particleBuffer = device.createBuffer({
      size: this.maxParticles * particleSize,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    this.renderBuffer = device.createBuffer({
      size: this.maxParticles * 48,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });

    this.paramBuffer = device.createBuffer({
      size: SimParamsStruct.size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._paramBuf = new Float32Array(SimParamsStruct.floatCount);
    this._paramView = SimParamsStruct.view(this._paramBuf);

    this.emitParamBuffer = device.createBuffer({
      size: EmitParamsStruct.size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._emitBuf = new Float32Array(EmitParamsStruct.floatCount);
    this._emitView = EmitParamsStruct.view(this._emitBuf);

    this.counterBuffer = device.createBuffer({
      size: 8,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    this.ensurePipelines();
  }

  /** Acquires both compute pipelines from the async pool and builds their
   *  bind groups once resolved. Safe to call every frame. */
  private ensurePipelines(): void {
    if (!this.device || !this.updateShader || !this.emitShader) return;
    const device = this.device;
    const pool = pipelinePool(device);

    if (!this.updatePipeline) {
      const updateShader = this.updateShader;
      this.updatePipeline = pool.acquireCompute("particle-compute:update", () => ({
        layout: "auto",
        compute: { module: updateShader, entryPoint: "cs_main" },
      }));
    }

    if (!this.emitPipeline) {
      const emitShader = this.emitShader;
      this.emitPipeline = pool.acquireCompute("particle-compute:emit", () => ({
        layout: "auto",
        compute: { module: emitShader, entryPoint: "cs_emit" },
      }));
    }

    // Bind groups need the resolved pipelines' layouts — build them late.
    if (this.updatePipeline && !this.bindGroup && this.particleBuffer && this.renderBuffer && this.paramBuffer && this.counterBuffer) {
      this.bindGroup = device.createBindGroup({
        layout: this.updatePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.particleBuffer } },
          { binding: 1, resource: { buffer: this.paramBuffer } },
          { binding: 2, resource: { buffer: this.counterBuffer } },
          { binding: 3, resource: { buffer: this.renderBuffer } },
        ],
      });
    }

    if (this.emitPipeline && !this.emitBindGroup && this.particleBuffer && this.renderBuffer && this.emitParamBuffer && this.counterBuffer) {
      this.emitBindGroup = device.createBindGroup({
        layout: this.emitPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.particleBuffer } },
          { binding: 1, resource: { buffer: this.emitParamBuffer } },
          { binding: 2, resource: { buffer: this.counterBuffer } },
          { binding: 3, resource: { buffer: this.renderBuffer } },
        ],
      });
    }
  }

  getParticleBuffer(): GPUBuffer | null {
    return this.particleBuffer;
  }

  /** Tightly packed instance data written by the compute shaders. Layout
   *  matches ParticleRenderPass's 48-byte vertex-instance format. */
  getRenderBuffer(): GPUBuffer | null {
    return this.renderBuffer;
  }

  getMaxParticles(): number {
    return this.maxParticles;
  }

  emit(params: Partial<ParticleComputeParams>): number {
    this.ensurePipelines();
    if (!this.device || !this.emitPipeline || !this.emitBindGroup) return 0;

    const dt = params.deltaTime ?? 0.016;
    if (!(dt > 0) || !Number.isFinite(dt)) return 0;

    const emitCount = Math.min(
      Math.max(0, Math.floor(params.emitCount ?? (params.emissionRate ?? 50) * dt)),
      this.maxParticles,
    );

    if (emitCount === 0) return 0;

    const view = this._emitView!;
    view.setU32("emitCount", emitCount);
    view.setU32("maxParticles", this.maxParticles);
    view.set("speed", params.speed ?? 5);
    view.set("speedVariance", params.speedVariance ?? 1);
    view.set("lifetime", params.lifetime ?? 2);
    view.set("lifetimeVariance", params.lifetimeVariance ?? 0.5);
    view.set("startSize", params.startSize ?? 0.2);
    view.set("sizeVariance", params.sizeVariance ?? 0.05);
    view.set("startColor", params.startColor ?? [1, 1, 1, 1]);
    view.set("emitterPos", params.emitterPos ?? [0, 0, 0]);
    view.set("emitterDir", params.emitterDir ?? [0, 1, 0]);
    view.set("angularVelocity", params.angularVelocity ?? 0);
    view.set("angularVelocityVariance", params.angularVelocityVariance ?? 0);
    view.setU32("seed", this.nextSeed());
    view.setU32("shapeType", params.shapeType ?? 0);
    view.set("shapeSize", params.shapeSize ?? [0, 0, 0]);
    this.device.queue.writeBuffer(this.emitParamBuffer!, 0, this._emitBuf! as unknown as BufferSource);

    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.emitPipeline);
    pass.setBindGroup(0, this.emitBindGroup);
    pass.dispatchWorkgroups(Math.ceil(emitCount / 64));
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    return emitCount;
  }

  update(params: ParticleComputeParams): void {
    this.ensurePipelines();
    if (!this.device || !this.updatePipeline || !this.bindGroup) return;
    if (!(params.deltaTime > 0) || !Number.isFinite(params.deltaTime)) return;

    const view = this._paramView!;
    view.set("deltaTime", params.deltaTime);
    view.set("gravity", params.gravity);
    view.set("drag", params.drag);
    view.setU32("emitCount", 0);
    view.setU32("maxParticles", Math.min(params.maxParticles, this.maxParticles));
    view.set("emissionRate", params.emissionRate);
    view.set("speed", params.speed);
    view.set("speedVariance", params.speedVariance);
    view.set("lifetime", params.lifetime);
    view.set("lifetimeVariance", params.lifetimeVariance);
    view.set("startSize", params.startSize);
    view.set("endSize", params.endSize);
    view.set("sizeVariance", params.sizeVariance);
    view.set("startColor", params.startColor);
    view.set("endColor", params.endColor);
    view.set("angularVelocity", params.angularVelocity);
    view.set("angularVelocityVariance", params.angularVelocityVariance);
    view.set("emitterPos", params.emitterPos);
    view.set("emitterDir", params.emitterDir);
    view.setU32("seed", this.nextSeed());
    this.device.queue.writeBuffer(this.paramBuffer!, 0, this._paramBuf! as unknown as BufferSource);

    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.updatePipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.maxParticles / 64));
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  execute(_ctx: GraphRenderContext): void {
    // Compute passes are invoked via emit() and update() directly
  }

  destroy(): void {
    this.particleBuffer?.destroy();
    this.renderBuffer?.destroy();
    this.paramBuffer?.destroy();
    this.emitParamBuffer?.destroy();
    this.counterBuffer?.destroy();
    this.particleBuffer = null;
    this.renderBuffer = null;
    this.paramBuffer = null;
    this.emitParamBuffer = null;
    this.counterBuffer = null;
    this.updatePipeline = null;
    this.emitPipeline = null;
    this._paramView = null;
    this._paramBuf = null;
    this._emitView = null;
    this._emitBuf = null;
  }
}
