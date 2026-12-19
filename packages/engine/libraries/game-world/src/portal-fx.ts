// ============================================================================
// PortalFX — GPU resources + surface draws for the paired sandbox portals.
//
// Each portal gets a half-res HDR texture rendered from a virtual camera
// pushed through the portal pair (see portalViewCamera in shared/portals).
// The surface is an ellipse disc drawn in the scene pass; its fragment shader
// samples the view texture by screen-space UV, so the aperture is a true
// see-through window. The rim glows in the portal's color; an unpaired portal
// shows an animated energy fill instead of a view.
// ============================================================================

import { DEPTH_FORMAT } from "@downdraft/engine";
import {
  PORTAL_COLORS, PORTAL_HALF_H, PORTAL_HALF_W,
  portalNormal, portalRight, portalUp,
  quatMul, quatRotateVec,
  type PortalDef,
} from "./portals";
import type { Quat, Vec3 } from "./types";

const PORTAL_TEX_SCALE = 0.5; // view textures render at half canvas res
const RING_SEGMENTS = 48;

const PORTAL_SHADER = /* wgsl */ `
struct PortalU {
  model: mat4x4f,
  viewProj: mat4x4f,
  color: vec4f,
  // x = viewport width, y = viewport height, z = linked, w = self/rim-only
  params: vec4f,
  params2: vec4f, // x = time seconds
};

@group(0) @binding(0) var<uniform> u: PortalU;
@group(0) @binding(1) var portalTex: texture_2d<f32>;
@group(0) @binding(2) var portalSamp: sampler;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) local: vec2f,
};

@vertex
fn vs(@location(0) p: vec2f) -> VsOut {
  var o: VsOut;
  o.pos = u.viewProj * (u.model * vec4f(p, 0.0, 1.0));
  o.local = p;
  return o;
}

@fragment
fn fs(v: VsOut) -> @location(0) vec4f {
  let r = length(v.local);
  let t = u.params2.x;
  var rgb: vec3f;
  if (u.params.z > 0.5 && u.params.w < 0.5) {
    // Linked portal — the view texture covers the whole framebuffer, so the
    // sample coordinate is just this pixel's framebuffer position.
    let uv = v.pos.xy / u.params.xy;
    rgb = textureSample(portalTex, portalSamp, uv).rgb;
  } else if (u.params.z > 0.5) {
    // Linked but self-view (rendered inside its own view pass): rim only,
    // interior transparent-dark — the aperture reads as a hole.
    rgb = vec3f(0.0);
  } else {
    // Unlinked (or self-view rim): slow swirl of portal-colored energy.
    let ang = atan2(v.local.y, v.local.x);
    let w = 0.5 + 0.5 * sin(ang * 3.0 - t * 2.2 + r * 9.0);
    rgb = u.color.rgb * (0.18 + 0.5 * w * (1.0 - r));
  }
  // Rim: colored bleed inward + hot edge ring (HDR values bloom).
  let rim = smoothstep(0.8, 0.96, r);
  rgb = mix(rgb, u.color.rgb * 1.25, rim * 0.4);
  rgb += u.color.rgb * smoothstep(0.94, 1.0, r) * (1.8 + 0.5 * sin(t * 5.0));
  return vec4f(rgb, 1.0);
}
`;

export class PortalFX {
  /** Portal defs by channel (0 = blue, 1 = orange). null = not placed. */
  private defs: [PortalDef | null, PortalDef | null] = [null, null];

  private texW = 0;
  private texH = 0;
  private colorTex: [GPUTexture | null, GPUTexture | null] = [null, null];
  private colorView: [GPUTextureView | null, GPUTextureView | null] = [null, null];
  private depthTex: GPUTexture | null = null;
  private depthView: GPUTextureView | null = null;
  private sampler: GPUSampler | null = null;

  private pipeline: GPURenderPipeline | null = null;
  private vb: GPUBuffer | null = null;
  private ib: GPUBuffer | null = null;
  private indexCount = 0;
  /** Per-view, per-portal uniform buffers. view 0 = main pass; views 1/2 =
   *  the two portal-view passes. Portal views share the frame's single
   *  submit, so per-view uniform data needs distinct buffers (queue
   *  writeBuffer ordering can't express per-view contents on one buffer). */
  private uniforms: (GPUBuffer | null)[][] = [[null, null], [null, null], [null, null]];
  /** Per-view per-portal bind group sampling that portal's own view texture. */
  private bindGroups: (GPUBindGroup | null)[][] = [[null, null], [null, null], [null, null]];
  /** Alternate groups sampling the OTHER portal's texture — used when a
   *  portal's own surface is drawn inside its own view texture (binding the
   *  attachment texture would be a usage conflict; the shader never samples
   *  it anyway in rim-only mode). */
  private altBindGroups: (GPUBindGroup | null)[][] = [[null, null], [null, null], [null, null]];

  /**
   * Injected by the renderer: interpolated world transform for an entity id
   * (null when the slot is empty). Anchored portals resolve through it so a
   * prop-mounted aperture tracks its host smoothly at render rate.
   */
  resolveEntity: ((entityId: number) => { pos: Vec3; quat: Quat } | null) | null = null;

  getDef(which: number): PortalDef | null {
    const def = this.defs[which];
    if (!def) return null;
    const a = def.anchor;
    if (a) {
      const t = this.resolveEntity?.(a.entityId);
      if (!t) return null; // host prop gone — sim's portal_updated lands shortly
      const off = quatRotateVec(t.quat, a.localPos);
      def.pos[0] = t.pos[0] + off[0];
      def.pos[1] = t.pos[1] + off[1];
      def.pos[2] = t.pos[2] + off[2];
      const q = quatMul(t.quat, a.localQuat);
      def.quat[0] = q[0]; def.quat[1] = q[1]; def.quat[2] = q[2]; def.quat[3] = q[3];
    }
    return def;
  }
  hasPair(): boolean { return this.getDef(0) !== null && this.getDef(1) !== null; }

  setPortal(which: number, def: PortalDef | null): void {
    this.defs[which] = def;
  }

  clear(): void {
    this.defs[0] = null;
    this.defs[1] = null;
  }

  /** Lazily build pipeline/mesh/sampler — called on the first frame a portal exists. */
  private ensureBuilt(device: GPUDevice): void {
    if (this.pipeline) return;
    const module = device.createShaderModule({ code: PORTAL_SHADER });
    this.pipeline = device.createRenderPipeline({
      label: "portal",
      layout: "auto",
      vertex: {
        module,
        entryPoint: "vs",
        buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }] }],
      },
      fragment: { module, entryPoint: "fs", targets: [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list", cullMode: "back" },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: "less" },
    });

    // Ellipse disc: center + ring fan. Local XY ∈ [-1,1]² scaled by the
    // model matrix to the aperture's half-extents.
    const verts = new Float32Array((RING_SEGMENTS + 2) * 2);
    verts[0] = 0; verts[1] = 0;
    for (let i = 0; i <= RING_SEGMENTS; i++) {
      const a = (i / RING_SEGMENTS) * Math.PI * 2;
      verts[(i + 1) * 2] = Math.cos(a);
      verts[(i + 1) * 2 + 1] = Math.sin(a);
    }
    const indices = new Uint16Array(RING_SEGMENTS * 3);
    for (let i = 0; i < RING_SEGMENTS; i++) {
      indices[i * 3] = 0;
      indices[i * 3 + 1] = i + 1;
      indices[i * 3 + 2] = i + 2;
    }
    this.vb = device.createBuffer({ label: "portal-vb", size: verts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.vb, 0, verts);
    this.ib = device.createBuffer({ label: "portal-ib", size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.ib, 0, indices);
    this.indexCount = indices.length;

    this.sampler = device.createSampler({
      label: "portal-samp",
      magFilter: "linear", minFilter: "linear",
      addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge",
    });
    for (let v = 0; v < 3; v++) {
      for (let i = 0; i < 2; i++) {
        this.uniforms[v][i] = device.createBuffer({
          label: `portal-u${i}-v${v}`, size: 176,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
    }
  }

  /** (Re)create the half-res view textures when needed. */
  ensureTargets(device: GPUDevice, w: number, h: number): void {
    this.ensureBuilt(device);
    const tw = Math.max(1, Math.floor(w * PORTAL_TEX_SCALE));
    const th = Math.max(1, Math.floor(h * PORTAL_TEX_SCALE));
    if (this.colorTex[0] && this.texW === tw && this.texH === th) return;
    this.texW = tw; this.texH = th;
    for (let i = 0; i < 2; i++) {
      this.colorTex[i]?.destroy();
      this.colorTex[i] = device.createTexture({
        label: `portal-tex${i}`,
        size: [tw, th, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.colorView[i] = this.colorTex[i]!.createView();
    }
    this.depthTex?.destroy();
    this.depthTex = device.createTexture({
      label: "portal-depth",
      size: [tw, th, 1],
      format: DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.depthView = this.depthTex.createView();
    this.rebuildBindGroups(device);
  }

  private rebuildBindGroups(device: GPUDevice): void {
    const layout = this.pipeline!.getBindGroupLayout(0);
    for (let v = 0; v < 3; v++) {
      for (let i = 0; i < 2; i++) {
        this.bindGroups[v][i] = device.createBindGroup({
          layout,
          entries: [
            { binding: 0, resource: { buffer: this.uniforms[v][i]! } },
            { binding: 1, resource: this.colorView[i]! },
            { binding: 2, resource: this.sampler! },
          ],
        });
        const other = this.colorView[1 - i];
        this.altBindGroups[v][i] = other
          ? device.createBindGroup({
            layout,
            entries: [
              { binding: 0, resource: { buffer: this.uniforms[v][i]! } },
              { binding: 1, resource: other },
              { binding: 2, resource: this.sampler! },
            ],
          })
          : null;
      }
    }
  }

  /** View texture size (for scissor/viewport + shader screen-UV scale). */
  getTargetSize(): [number, number] { return [this.texW, this.texH]; }

  /** Begin the render pass for portal `which`'s view texture. */
  beginViewPass(encoder: GPUCommandEncoder, which: number): GPURenderPassEncoder {
    return encoder.beginRenderPass({
      label: `portal-view${which}`,
      colorAttachments: [{
        view: this.colorView[which]!,
        loadOp: "clear",
        clearValue: { r: 0.25, g: 0.35, b: 0.45, a: 1 },
        storeOp: "store",
      }],
      depthStencilAttachment: {
        view: this.depthView!,
        depthLoadOp: "clear",
        depthClearValue: 1,
        depthStoreOp: "store",
      },
    });
  }

  /**
   * Draw portal surfaces into the currently-open scene pass.
   * `selfIndex` = the portal whose view texture this pass is rendering
   * (its own surface draws rim-only — sampling its own attachment is a
   * usage conflict and would recurse anyway). Pass null for the main view.
   */
  drawSurfaces(
    device: GPUDevice,
    pass: GPURenderPassEncoder,
    viewProj: Float32Array,
    vpW: number,
    vpH: number,
    selfIndex: number | null,
    time: number,
    /** 0 = main pass; 1/2 = portal-view passes (per-view uniform buffers —
     *  all view passes share the frame's single submit). */
    view = 0,
  ): void {
    if (!this.pipeline || !this.vb || !this.ib || !this.sampler) return;
    if (!this.defs[0] && !this.defs[1]) return;

    pass.setPipeline(this.pipeline);
    pass.setVertexBuffer(0, this.vb);
    pass.setIndexBuffer(this.ib, "uint16");

    const data = new Float32Array(44);
    for (let j = 0; j < 2; j++) {
      const def = this.getDef(j);
      if (!def) continue;
      const self = j === selfIndex;
      const linked = this.getDef(1 - j) !== null;

      // Model: world = pos + right·x·W + up·y·H (column-major basis).
      const r = portalRight(def);
      const up = portalUp(def);
      const n = portalNormal(def);
      data[0] = r[0] * PORTAL_HALF_W; data[1] = r[1] * PORTAL_HALF_W; data[2] = r[2] * PORTAL_HALF_W; data[3] = 0;
      data[4] = up[0] * PORTAL_HALF_H; data[5] = up[1] * PORTAL_HALF_H; data[6] = up[2] * PORTAL_HALF_H; data[7] = 0;
      data[8] = n[0]; data[9] = n[1]; data[10] = n[2]; data[11] = 0;
      data[12] = def.pos[0]; data[13] = def.pos[1]; data[14] = def.pos[2]; data[15] = 1;
      data.set(viewProj, 16);
      const c = PORTAL_COLORS[j];
      data[32] = c[0]; data[33] = c[1]; data[34] = c[2]; data[35] = 1;
      data[36] = vpW; data[37] = vpH;
      data[38] = linked ? 1 : 0;
      data[39] = self ? 1 : 0;
      data[40] = time;
      device.queue.writeBuffer(this.uniforms[view][j]!, 0, data);

      const bg = self ? (this.altBindGroups[view][j] ?? this.bindGroups[view][j]) : this.bindGroups[view][j];
      if (!bg) continue;
      pass.setBindGroup(0, bg);
      pass.drawIndexed(this.indexCount);
    }
  }

  dispose(): void {
    for (let i = 0; i < 2; i++) {
      this.colorTex[i]?.destroy();
      this.colorTex[i] = null;
      this.colorView[i] = null;
    }
    for (let v = 0; v < 3; v++) {
      for (let i = 0; i < 2; i++) {
        this.uniforms[v][i]?.destroy();
        this.uniforms[v][i] = null;
        this.bindGroups[v][i] = null;
        this.altBindGroups[v][i] = null;
      }
    }
    this.depthTex?.destroy();
    this.depthTex = null;
    this.depthView = null;
    this.vb?.destroy();
    this.ib?.destroy();
    this.vb = null;
    this.ib = null;
    this.pipeline = null;
    this.texW = 0;
    this.texH = 0;
    this.defs = [null, null];
  }
}
