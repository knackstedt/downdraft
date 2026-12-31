import type { StructView, WgslStruct } from "@downdraft/engine/shader-graph";
import { f32, mat4x4f, vec3f, wgsl } from "@downdraft/engine/shader-graph";
import { type Mat4 } from "wgpu-matrix";
import type { GraphRenderContext } from "../index";
import { RenderPass } from "../index";
import { pipelinePool } from "../render/pipeline-pool";
import { createValidatedShaderModule } from "../render/shader-validator";
import type { ParticleGPUData } from "./particle-data";

// ─── Uniform structs (single source of truth for layout) ───────────────────
const CameraUniformsStruct: WgslStruct = wgsl.struct("CameraUniforms", {
  viewProj: mat4x4f,
  cameraPos: vec3f,
  _pad: f32,
});

const PARTICLE_VERTEX_SHADER = `
${CameraUniformsStruct.wgsl}

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(0) @binding(1) var particleTex: texture_2d<f32>;
@group(0) @binding(2) var texSampler: sampler;

struct ParticleInstance {
  @location(0) position: vec3<f32>,
  @location(1) color: vec4<f32>,
  @location(2) size: f32,
  @location(3) rotation: f32,
};

struct VertexOutput {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
};

fn rotate2d(v: vec2<f32>, angle: f32) -> vec2<f32> {
  let c = cos(angle);
  let s = sin(angle);
  return vec2<f32>(v.x * c - v.y * s, v.x * s + v.y * c);
}

@vertex
fn vs_main(
  @location(0) position: vec3<f32>,
  @location(1) color: vec4<f32>,
  @location(2) size: f32,
  @location(3) rotation: f32,
  @builtin(vertex_index) vi: u32,
) -> VertexOutput {
  // Quad: 2 triangles = 6 vertices
  let corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
  );

  let corner = corners[vi];
  let rotated = rotate2d(corner, rotation);

  // Spherical billboard basis from the camera position. Dead GPU instances
  // sit at the origin with size 0, so keep the basis finite even when the
  // center coincides with the camera.
  var forward = vec3<f32>(0.0, 0.0, 1.0);
  let toParticle = position - camera.cameraPos;
  if (length(toParticle) > 0.000001) {
    forward = normalize(toParticle);
  }
  var upRef = vec3<f32>(0.0, 1.0, 0.0);
  if (abs(forward.y) > 0.99) {
    upRef = vec3<f32>(1.0, 0.0, 0.0);
  }
  let right = normalize(cross(upRef, forward));
  let up = cross(forward, right);
  let worldPos = position + right * (rotated.x * size) + up * (rotated.y * size);

  var output: VertexOutput;
  output.clipPosition = camera.viewProj * vec4<f32>(worldPos, 1.0);
  output.uv = corner * 0.5 + 0.5;
  output.color = color;
  return output;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  let texColor = textureSample(particleTex, texSampler, input.uv);
  return input.color * texColor;
}
`;

const PARTICLE_VERTEX_SHADER_NO_TEX = `
${CameraUniformsStruct.wgsl}

@group(0) @binding(0) var<uniform> camera: CameraUniforms;

struct VertexOutput {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
};

fn rotate2d(v: vec2<f32>, angle: f32) -> vec2<f32> {
  let c = cos(angle);
  let s = sin(angle);
  return vec2<f32>(v.x * c - v.y * s, v.x * s + v.y * c);
}

@vertex
fn vs_main(
  @location(0) position: vec3<f32>,
  @location(1) color: vec4<f32>,
  @location(2) size: f32,
  @location(3) rotation: f32,
  @builtin(vertex_index) vi: u32,
) -> VertexOutput {
  let corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
  );

  let corner = corners[vi];
  let rotated = rotate2d(corner, rotation);

  // Spherical billboard basis from the camera position. Dead GPU instances
  // sit at the origin with size 0, so keep the basis finite even when the
  // center coincides with the camera.
  var forward = vec3<f32>(0.0, 0.0, 1.0);
  let toParticle = position - camera.cameraPos;
  if (length(toParticle) > 0.000001) {
    forward = normalize(toParticle);
  }
  var upRef = vec3<f32>(0.0, 1.0, 0.0);
  if (abs(forward.y) > 0.99) {
    upRef = vec3<f32>(1.0, 0.0, 0.0);
  }
  let right = normalize(cross(upRef, forward));
  let up = cross(forward, right);
  let worldPos = position + right * (rotated.x * size) + up * (rotated.y * size);

  var output: VertexOutput;
  output.clipPosition = camera.viewProj * vec4<f32>(worldPos, 1.0);
  output.uv = corner * 0.5 + 0.5;
  output.color = color;
  return output;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  // Soft circular falloff
  let d = length(input.uv - 0.5) * 2.0;
  let alpha = 1.0 - smoothstep(0.8, 1.0, d);
  return vec4<f32>(input.color.rgb, input.color.a * alpha);
}
`;

const INSTANCE_STRIDE = 48; // 3 pos + 4 color + 1 size + 1 rot + padding = 12 floats * 4

const ADDITIVE_BLEND: GPUBlendState = {
  color: { srcFactor: "src-alpha", dstFactor: "one", operation: "add" },
  alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
};

const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
};

function particlePipelineDescriptor(
  shaderModule: GPUShaderModule,
  surfaceFormat: GPUTextureFormat,
  blend: GPUBlendState,
): GPURenderPipelineDescriptor {
  return {
    layout: "auto",
    vertex: {
      module: shaderModule,
      entryPoint: "vs_main",
      buffers: [{
        arrayStride: INSTANCE_STRIDE,
        stepMode: "instance",
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x4" },
          { shaderLocation: 2, offset: 28, format: "float32" },
          { shaderLocation: 3, offset: 32, format: "float32" },
        ],
      }],
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fs_main",
      targets: [{ format: surfaceFormat, blend }],
    },
    primitive: { topology: "triangle-list" },
  };
}

export class ParticleRenderPass extends RenderPass {
  name = "particle-render";
  private device: GPUDevice | null = null;
  private surfaceFormat: GPUTextureFormat;
  private pipeline: GPURenderPipeline | null = null;
  private pipelineAlpha: GPURenderPipeline | null = null;
  private pipelineNoTex: GPURenderPipeline | null = null;
  private pipelineNoTexAlpha: GPURenderPipeline | null = null;
  private shaderModule: GPUShaderModule | null = null;
  private shaderModuleNoTex: GPUShaderModule | null = null;
  private instanceBuffer: GPUBuffer | null = null;
  private cameraBuffer: GPUBuffer | null = null;
  private bindGroup: GPUBindGroup | null = null;
  private bindGroupAlpha: GPUBindGroup | null = null;
  private bindGroupNoTex: GPUBindGroup | null = null;
  private bindGroupNoTexAlpha: GPUBindGroup | null = null;
  private texture: GPUTexture | null = null;
  private textureView: GPUTextureView | null = null;
  private sampler: GPUSampler | null = null;
  private maxInstances: number;
  private useTexture: boolean = false;
  private _cameraView: StructView | null = null;
  private _cameraBuf: Float32Array | null = null;

  constructor(surfaceFormat: GPUTextureFormat = "rgba16float", maxInstances: number = 10000) {
    super();
    this.surfaceFormat = surfaceFormat;
    this.maxInstances = maxInstances;
  }

  prepare(device: GPUDevice): void {
    this.device = device;
    this.shaderModule = createValidatedShaderModule(device, { code: PARTICLE_VERTEX_SHADER, label: "ParticleRenderPass" });
    this.shaderModuleNoTex = createValidatedShaderModule(device, { code: PARTICLE_VERTEX_SHADER_NO_TEX, label: "ParticleRenderPass.noTex" });

    this.cameraBuffer = device.createBuffer({
      size: 80, // mat4x4 (64) + vec3 (12) + pad (4)
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._cameraBuf = new Float32Array(CameraUniformsStruct.floatCount);
    this._cameraView = CameraUniformsStruct.view(this._cameraBuf);

    this.instanceBuffer = device.createBuffer({
      size: this.maxInstances * INSTANCE_STRIDE,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });

    // Default 1x1 white texture
    this.texture = device.createTexture({
      size: [1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const whitePixel = new Uint8Array([255, 255, 255, 255]);
    device.queue.writeTexture(
      { texture: this.texture },
      whitePixel as unknown as BufferSource,
      { bytesPerRow: 4, rowsPerImage: 1 },
      [1, 1],
    );
    this.textureView = this.texture.createView();
    this.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
    });

    // Kick pipeline compiles on the device-wide async pool — they run
    // off the render thread; renderInstances() retries acquisition until
    // ready and skips drawing while pending.
    this.ensurePipelines();
  }

  private ensurePipelines(): void {
    if (!this.device || !this.shaderModule || !this.shaderModuleNoTex || !this.cameraBuffer) return;
    const device = this.device;
    const pool = pipelinePool(device);
    const surfaceFormat = this.surfaceFormat;
    const shaderModule = this.shaderModule;
    const shaderModuleNoTex = this.shaderModuleNoTex;

    if (!this.pipeline) {
      this.pipeline = pool.acquireRender(`particles:additive:${surfaceFormat}`, () =>
        particlePipelineDescriptor(shaderModule, surfaceFormat, ADDITIVE_BLEND));
    }
    if (!this.pipelineAlpha) {
      this.pipelineAlpha = pool.acquireRender(`particles:alpha:${surfaceFormat}`, () =>
        particlePipelineDescriptor(shaderModule, surfaceFormat, ALPHA_BLEND));
    }
    if (!this.pipelineNoTex) {
      this.pipelineNoTex = pool.acquireRender(`particles-notex:additive:${surfaceFormat}`, () =>
        particlePipelineDescriptor(shaderModuleNoTex, surfaceFormat, ADDITIVE_BLEND));
    }
    if (!this.pipelineNoTexAlpha) {
      this.pipelineNoTexAlpha = pool.acquireRender(`particles-notex:alpha:${surfaceFormat}`, () =>
        particlePipelineDescriptor(shaderModuleNoTex, surfaceFormat, ALPHA_BLEND));
    }

    // Bind groups need the resolved pipelines' layouts — build them late.
    if (this.textureView && this.sampler) {
      if (this.pipeline && !this.bindGroup) {
        this.bindGroup = device.createBindGroup({
          layout: this.pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: this.cameraBuffer } },
            { binding: 1, resource: this.textureView },
            { binding: 2, resource: this.sampler },
          ],
        });
      }
      if (this.pipelineAlpha && !this.bindGroupAlpha) {
        this.bindGroupAlpha = device.createBindGroup({
          layout: this.pipelineAlpha.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: this.cameraBuffer } },
            { binding: 1, resource: this.textureView },
            { binding: 2, resource: this.sampler },
          ],
        });
      }
    }

    if (this.pipelineNoTex && !this.bindGroupNoTex) {
      this.bindGroupNoTex = device.createBindGroup({
        layout: this.pipelineNoTex.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.cameraBuffer } }],
      });
    }
    if (this.pipelineNoTexAlpha && !this.bindGroupNoTexAlpha) {
      this.bindGroupNoTexAlpha = device.createBindGroup({
        layout: this.pipelineNoTexAlpha.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.cameraBuffer } }],
      });
    }
  }

  private selectPipeline(additive: boolean): { pipeline: GPURenderPipeline; bindGroup: GPUBindGroup } | null {
    if (this.useTexture) {
      const pipeline = additive ? this.pipeline : this.pipelineAlpha;
      const bindGroup = additive ? this.bindGroup : this.bindGroupAlpha;
      return pipeline && bindGroup ? { pipeline, bindGroup } : null;
    }
    const pipeline = additive ? this.pipelineNoTex : this.pipelineNoTexAlpha;
    const bindGroup = additive ? this.bindGroupNoTex : this.bindGroupNoTexAlpha;
    return pipeline && bindGroup ? { pipeline, bindGroup } : null;
  }

  setCamera(viewProj: Mat4, cameraPos: [number, number, number]): void {
    if (!this.device || !this.cameraBuffer) return;
    const view = this._cameraView!;
    view.set("viewProj", viewProj as Float32Array);
    view.set("cameraPos", cameraPos);
    this.device.queue.writeBuffer(this.cameraBuffer, 0, this._cameraBuf! as unknown as BufferSource);
  }

  setTexture(texture: GPUTexture): void {
    if (!this.device) return;
    this.textureView = texture.createView();
    // Rebuild the bind group once the pipeline resolves (it may still be
    // compiling asynchronously when setTexture is called).
    this.bindGroup = null;
    this.bindGroupAlpha = null;
    this.useTexture = true;
    this.ensurePipelines();
  }

  renderInstances(ctx: GraphRenderContext, data: ParticleGPUData, maxParticles: number, additive: boolean = true): void {
    if (!this.device || !ctx.pass) return;
    this.ensurePipelines();
    const activeCount = this._countActive(data, maxParticles);
    if (activeCount === 0) return;

    // Build compacted instance data (only active particles)
    const instanceData = new Float32Array(activeCount * 12);
    let writeIdx = 0;
    for (let i = 0; i < maxParticles && writeIdx < activeCount; i++) {
      if (!data.active[i]) continue;
      const o = writeIdx * 12;
      instanceData[o + 0] = data.position[i * 3 + 0];
      instanceData[o + 1] = data.position[i * 3 + 1];
      instanceData[o + 2] = data.position[i * 3 + 2];
      instanceData[o + 3] = data.color[i * 4 + 0];
      instanceData[o + 4] = data.color[i * 4 + 1];
      instanceData[o + 5] = data.color[i * 4 + 2];
      instanceData[o + 6] = data.color[i * 4 + 3];
      instanceData[o + 7] = data.size[i];
      instanceData[o + 8] = data.rotation[i];
      writeIdx++;
    }

    const byteSize = Math.min(activeCount * INSTANCE_STRIDE, this.maxInstances * INSTANCE_STRIDE);
    this.device.queue.writeBuffer(this.instanceBuffer!, 0, instanceData.subarray(0, byteSize / 4) as unknown as BufferSource);

    const tracked = ctx.pass;

    const selected = this.selectPipeline(additive);
    if (!selected) return;
    tracked.setPipeline(selected.pipeline);
    tracked.setBindGroup(0, selected.bindGroup);
    tracked.setVertexBuffer(0, this.instanceBuffer!);
    tracked.draw(6, Math.min(activeCount, this.maxInstances));
  }


  /** Render GPU-computed particles directly from a tightly packed instance
   * buffer written by ParticleComputePass. Dead instances have size 0 and
   * collapse to degenerate triangles, so no CPU readback/compaction is needed. */
  renderGpuInstances(ctx: GraphRenderContext, instanceBuffer: GPUBuffer, maxParticles: number, additive: boolean = true): void {
    if (!this.device || !ctx.pass || maxParticles <= 0) return;
    this.ensurePipelines();
    const tracked = ctx.pass;
    const selected = this.selectPipeline(additive);
    if (!selected) return;
    tracked.setPipeline(selected.pipeline);
    tracked.setBindGroup(0, selected.bindGroup);
    tracked.setVertexBuffer(0, instanceBuffer);
    tracked.draw(6, Math.min(maxParticles, this.maxInstances));
  }

  private _countActive(data: ParticleGPUData, max: number): number {
    let count = 0;
    for (let i = 0; i < max; i++) {
      if (data.active[i]) count++;
    }
    return count;
  }

  execute(ctx: GraphRenderContext): void {
    // Use renderInstances() directly with particle data
    void ctx;
  }

  destroy(): void {
    this.instanceBuffer?.destroy();
    this.cameraBuffer?.destroy();
    this.texture?.destroy();
    this.instanceBuffer = null;
    this.cameraBuffer = null;
    this.texture = null;
    this.textureView = null;
    this.pipeline = null;
    this.pipelineAlpha = null;
    this.pipelineNoTex = null;
    this.pipelineNoTexAlpha = null;
    this.bindGroup = null;
    this.bindGroupAlpha = null;
    this.bindGroupNoTex = null;
    this.bindGroupNoTexAlpha = null;
    this._cameraView = null;
    this._cameraBuf = null;
  }
}
