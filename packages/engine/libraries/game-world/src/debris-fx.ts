// ============================================================================
// DebrisFX — reusable GPU debris bursts for prop destruction.
//
// Renderer-only visual shards: no sim entities. The system integrates a small
// CPU particle set and draws tumbling cubes through one instanced pipeline.
// Games with bespoke prop pipelines may still implement their own debris, but
// this pass gives every game-world adopter a complete standard visual.
// ============================================================================

import type { RngFn } from "@downdraft/engine";
import type { Vec3 } from "./types";

const DEBRIS_MAX = 1024;
// pos3+scale, quat xyzw, color rgba = 12 floats.
const DEBRIS_STRIDE = 12;

const DEBRIS_SHADER = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f,
  cameraPos: vec3f,
  time: f32,
  sunDir: vec3f,
  ambient: f32,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
struct Shard {
  posScale: vec4f,
  rot: vec4f,
  color: vec4f,
};
@group(0) @binding(1) var<storage, read> shards: array<Shard>;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) normal: vec3f,
  @location(1) color: vec4f,
};

fn qrot(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

@vertex
fn vs(@location(0) pos: vec3f, @location(1) nrm: vec3f, @builtin(instance_index) ii: u32) -> VOut {
  let s = shards[ii];
  let world = s.posScale.xyz + qrot(s.rot, pos * s.posScale.w);
  var out: VOut;
  out.clip = u.viewProj * vec4f(world, 1.0);
  out.normal = qrot(s.rot, nrm);
  out.color = s.color;
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let n = normalize(in.normal);
  let sun = max(dot(n, normalize(-u.sunDir)), 0.0);
  let hemi = n.y * 0.5 + 0.5;
  let light = u.ambient * (0.65 + 0.35 * hemi) + sun * 0.85;
  return vec4f(in.color.rgb * light, in.color.a);
}
`;

interface DebrisParticle {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  qx: number; qy: number; qz: number; qw: number;
  wx: number; wy: number; wz: number;
  age: number; life: number;
  size: number;
  r: number; g: number; b: number; a: number;
}

export interface DebrisBurstOptions {
  position: Vec3;
  /** Source prop scale — debris size and burst energy scale with it. */
  scale?: number;
  count?: number;
  color?: [number, number, number];
  /** Outward speed multiplier. */
  power?: number;
}

export interface DebrisFXOptions {
  device: GPUDevice;
  format: GPUTextureFormat;
  depthFormat: GPUTextureFormat;
  groundY?: number;
  sunDir?: Vec3;
  ambient?: number;
  gravity?: number;
  /** Optional deterministic randomness source (defaults to Math.random). */
  rng?: RngFn;
}

export class DebrisFX {
  private device: GPUDevice;
  private format: GPUTextureFormat;
  private depthFormat: GPUTextureFormat;
  private pipeline: GPURenderPipeline | null = null;
  private vb: GPUBuffer | null = null;
  private ubuf: GPUBuffer | null = null;
  private sbuf: GPUBuffer | null = null;
  private bg: GPUBindGroup | null = null;
  private particles: DebrisParticle[] = [];
  private data = new Float32Array(DEBRIS_MAX * DEBRIS_STRIDE);
  private time = 0;
  groundY: number;
  sunDir: Vec3;
  ambient: number;
  gravity: number;
  private rng: RngFn;

  constructor(options: DebrisFXOptions) {
    this.device = options.device;
    this.format = options.format;
    this.depthFormat = options.depthFormat;
    this.groundY = options.groundY ?? 0;
    this.sunDir = options.sunDir ?? [-0.45, -0.8, -0.35];
    this.ambient = options.ambient ?? 0.45;
    this.gravity = options.gravity ?? 9.8;
    this.rng = options.rng ?? Math.random;
    this.build();
  }

  count(): number { return this.particles.length; }

  spawnBurst(opts: DebrisBurstOptions): void {
    const scale = opts.scale ?? 1;
    const count = opts.count ?? Math.max(8, Math.min(28, Math.round(10 + scale * 4)));
    const color = opts.color ?? [0.55, 0.48, 0.38];
    const power = opts.power ?? 1;
    for (let i = 0; i < count; i++) {
      if (this.particles.length >= DEBRIS_MAX) this.particles.shift();
      const a = this.rng() * Math.PI * 2;
      const up = this.rng();
      const sp = (0.8 + this.rng() * 2.2) * power * Math.min(3, 0.6 + scale * 0.35);
      const size = (0.06 + this.rng() * 0.1) * Math.min(2.5, Math.max(0.55, scale * 0.45));
      const q = randomQuat(this.rng);
      this.particles.push({
        x: opts.position[0] + (this.rng() - 0.5) * scale * 0.4,
        y: opts.position[1] + (this.rng() - 0.5) * scale * 0.4,
        z: opts.position[2] + (this.rng() - 0.5) * scale * 0.4,
        vx: Math.cos(a) * sp * (1 - up * 0.45),
        vy: 1.2 + up * sp * 1.5,
        vz: Math.sin(a) * sp * (1 - up * 0.45),
        qx: q[0], qy: q[1], qz: q[2], qw: q[3],
        wx: (this.rng() - 0.5) * 10,
        wy: (this.rng() - 0.5) * 10,
        wz: (this.rng() - 0.5) * 10,
        age: 0,
        life: 1.0 + this.rng() * 0.9,
        size,
        r: color[0] * (0.75 + this.rng() * 0.5),
        g: color[1] * (0.75 + this.rng() * 0.5),
        b: color[2] * (0.75 + this.rng() * 0.5),
        a: 1,
      });
    }
  }

  clear(): void { this.particles.length = 0; }

  update(dt: number): void {
    this.time += dt;
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += dt;
      if (p.age >= p.life) {
        this.particles.splice(i, 1);
        continue;
      }
      p.vy -= this.gravity * dt;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      const floor = this.groundY + p.size * 0.5;
      if (p.y < floor && p.vy < 0) {
        p.y = floor;
        p.vy = -p.vy * 0.38;
        p.vx *= 0.72; p.vz *= 0.72;
        p.wx *= 0.7; p.wy *= 0.7; p.wz *= 0.7;
      }
      integrateQuat(p, dt);
    }
  }

  /** Draw debris into a color pass. `viewProj` is the frame's 4×4 matrix. */
  render(pass: GPURenderPassEncoder, viewProj: Float32Array, cameraPos: Vec3 = [0, 0, 0]): void {
    if (!this.pipeline || !this.ubuf || !this.sbuf || !this.bg || this.particles.length === 0) return;
    const u = new Float32Array(24);
    u.set(viewProj, 0);
    u[16] = cameraPos[0]; u[17] = cameraPos[1]; u[18] = cameraPos[2]; u[19] = this.time;
    u[20] = this.sunDir[0]; u[21] = this.sunDir[1]; u[22] = this.sunDir[2]; u[23] = this.ambient;
    this.device.queue.writeBuffer(this.ubuf, 0, u);

    const n = Math.min(this.particles.length, DEBRIS_MAX);
    for (let i = 0; i < n; i++) {
      const p = this.particles[i];
      const o = i * DEBRIS_STRIDE;
      const fade = Math.min(1, (p.life - p.age) / Math.min(0.45, p.life * 0.45));
      const shrink = 0.35 + 0.65 * Math.max(0, fade);
      this.data[o] = p.x; this.data[o + 1] = p.y; this.data[o + 2] = p.z;
      this.data[o + 3] = p.size * shrink;
      this.data[o + 4] = p.qx; this.data[o + 5] = p.qy; this.data[o + 6] = p.qz; this.data[o + 7] = p.qw;
      this.data[o + 8] = p.r; this.data[o + 9] = p.g; this.data[o + 10] = p.b; this.data[o + 11] = p.a * fade;
    }
    this.device.queue.writeBuffer(this.sbuf, 0, this.data, 0, n * DEBRIS_STRIDE);
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bg);
    pass.setVertexBuffer(0, this.vb!);
    pass.draw(CUBE_VERT_COUNT, n, 0, 0);
  }

  dispose(): void {
    this.vb?.destroy(); this.ubuf?.destroy(); this.sbuf?.destroy();
    this.vb = null; this.ubuf = null; this.sbuf = null; this.bg = null; this.pipeline = null;
    this.particles.length = 0;
  }

  private build(): void {
    const device = this.device;
    this.vb = device.createBuffer({ label: "game-world-debris-vb", size: CUBE_VERTS.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.vb, 0, CUBE_VERTS as Float32Array<ArrayBuffer>);
    this.ubuf = device.createBuffer({ label: "game-world-debris-u", size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sbuf = device.createBuffer({ label: "game-world-debris-instances", size: this.data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const shader = device.createShaderModule({ label: "game-world-debris", code: DEBRIS_SHADER });
    this.pipeline = device.createRenderPipeline({
      label: "game-world-debris",
      layout: "auto",
      vertex: {
        module: shader,
        entryPoint: "vs",
        buffers: [{
          arrayStride: 24,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x3" },
            { shaderLocation: 1, offset: 12, format: "float32x3" },
          ],
        }],
      },
      fragment: {
        module: shader,
        entryPoint: "fs",
        targets: [{
          format: this.format,
          blend: {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          },
        }],
      },
      primitive: { topology: "triangle-list", cullMode: "back" },
      depthStencil: { format: this.depthFormat, depthWriteEnabled: true, depthCompare: "less" },
    });
    this.bg = device.createBindGroup({
      label: "game-world-debris-bg",
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.ubuf } },
        { binding: 1, resource: { buffer: this.sbuf } },
      ],
    });
  }
}

function randomQuat(rng: RngFn): [number, number, number, number] {
  const x = rng() * 2 - 1, y = rng() * 2 - 1, z = rng() * 2 - 1;
  const l = Math.hypot(x, y, z) || 1;
  const angle = rng() * Math.PI * 2;
  const s = Math.sin(angle / 2) / l;
  return [x * s, y * s, z * s, Math.cos(angle / 2)];
}

function integrateQuat(p: DebrisParticle, dt: number): void {
  // Small-angle angular velocity integration: q += 0.5 * ωq * dt.
  const hx = 0.5 * p.wx * dt, hy = 0.5 * p.wy * dt, hz = 0.5 * p.wz * dt;
  const qx = p.qx, qy = p.qy, qz = p.qz, qw = p.qw;
  const dx = hx * qw + hy * qz - hz * qy;
  const dy = hy * qw + hz * qx - hx * qz;
  const dz = hz * qw + hx * qy - hy * qx;
  const dw = -hx * qx - hy * qy - hz * qz;
  p.qx += dx; p.qy += dy; p.qz += dz; p.qw += dw;
  const l = Math.hypot(p.qx, p.qy, p.qz, p.qw) || 1;
  p.qx /= l; p.qy /= l; p.qz /= l; p.qw /= l;
}

function buildCubeVertices(): Float32Array {
  const faces = [
    { n: [1, 0, 0], c: [0.5, -0.5, -0.5], u: [0, 1, 0], v: [0, 0, 1] },
    { n: [-1, 0, 0], c: [-0.5, -0.5, 0.5], u: [0, 1, 0], v: [0, 0, -1] },
    { n: [0, 1, 0], c: [-0.5, 0.5, -0.5], u: [0, 0, 1], v: [1, 0, 0] },
    { n: [0, -1, 0], c: [-0.5, -0.5, -0.5], u: [1, 0, 0], v: [0, 0, 1] },
    { n: [0, 0, 1], c: [-0.5, -0.5, 0.5], u: [1, 0, 0], v: [0, 1, 0] },
    { n: [0, 0, -1], c: [0.5, -0.5, -0.5], u: [-1, 0, 0], v: [0, 1, 0] },
  ];
  const out = new Float32Array(6 * 6 * 6);
  let o = 0;
  for (let fi = 0; fi < faces.length; fi++) {
    const f = faces[fi];
    const corner = (su: number, tv: number) => [
      f.c[0] + f.u[0] * su + f.v[0] * tv,
      f.c[1] + f.u[1] * su + f.v[1] * tv,
      f.c[2] + f.u[2] * su + f.v[2] * tv,
    ];
    const verts = [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 0), corner(1, 1), corner(0, 1)];
    for (let vi = 0; vi < 6; vi++) {
      out[o++] = verts[vi][0]; out[o++] = verts[vi][1]; out[o++] = verts[vi][2];
      out[o++] = f.n[0]; out[o++] = f.n[1]; out[o++] = f.n[2];
    }
  }
  return out;
}

const CUBE_VERTS = buildCubeVertices();
const CUBE_VERT_COUNT = CUBE_VERTS.length / 6;
