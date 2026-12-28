// ============================================================================
// PropDeformationFX — reusable CPU+GPU permanent mesh-dent manager.
//
// Builtin cube/sphere props get private subdivided vertex/index buffers on the
// first dent. Model props use the same crater math against CPU copies supplied
// by a small adapter, then re-upload through that adapter. The class owns all
// deformation state and buffer updates; the host renderer remains responsible
// for issuing draws with whichever material pipeline it uses.
// ============================================================================

import {
  buildDeformCube, buildWeldGroups, compactHoleIndices, dentCarve,
  generateDeformSphere, rayExitT, rebuildNormals,
} from "./mesh-deform";
import type { Quat, Vec3 } from "./types";

const DEFORM_CUBE_DIV = 20;
let DEFORM_CUBE_GEO: { verts: Float32Array; indices: Uint16Array } | null = null;
let DEFORM_SPHERE_GEO: { vertices: Float32Array; indices: Uint16Array } | null = null;

function cubeGeo(): { verts: Float32Array; indices: Uint16Array } {
  if (!DEFORM_CUBE_GEO) DEFORM_CUBE_GEO = buildDeformCube(DEFORM_CUBE_DIV);
  return DEFORM_CUBE_GEO;
}
function sphereGeo(): { vertices: Float32Array; indices: Uint16Array } {
  if (!DEFORM_SPHERE_GEO) DEFORM_SPHERE_GEO = generateDeformSphere(0.5, 48, 32);
  return DEFORM_SPHERE_GEO;
}

/** Private geometry for a deformed builtin prop. Layout is pos3+uv2+nrm3,
 *  stride 8 — the reference renderer's builtin prop layout. */
export interface DeformedBuiltinGeom {
  vb: GPUBuffer;
  ib: GPUBuffer;
  verts: Float32Array;
  orig: Float32Array;
  groups: number[][];
  dirs: Float32Array;
  indices: Uint16Array;
  holeVerts: Uint8Array;
  isSphere: boolean;
  indexCount: number;
}

export interface DeformModelMeshSource {
  /** pos3+normal3, stride 6. */
  vertices: Float32Array;
  uvs: Float32Array | null;
  colors: Float32Array | null;
  indices: Uint16Array | Uint32Array;
  vertexCount: number;
}

export interface DeformModelSource {
  meshes: DeformModelMeshSource[];
  bounds?: { min: Vec3; max: Vec3 } | null;
}

/** Adapter into the host's model renderer/cache. */
export interface DeformModelAdapter {
  getModel(nodeId: string): DeformModelSource | null;
  updateVertexBuffer(nodeId: string, meshIndex: number, interleaved: Float32Array): void;
  updateIndexBuffer(nodeId: string, meshIndex: number, indices: Uint16Array | Uint32Array, liveCount: number): void;
}

export interface DeformedModelMeshState {
  verts: Float32Array;
  orig: Float32Array;
  groups: number[][];
  dirs: Float32Array;
  interleaved: Float32Array;
  uvs: Float32Array | null;
  colors: Float32Array | null;
  indices: Uint16Array | Uint32Array;
  holeVerts: Uint8Array;
  indexCount: number;
  vertexCount: number;
}

export interface DeformedModelState {
  nodeId: string;
  boundsMin: Vec3;
  boundsMax: Vec3;
  meshScale: number;
  meshes: DeformedModelMeshState[];
}

export interface PropDeformTarget {
  pos: Vec3;
  quat: Quat;
  scale: number;
  /** Builtin shape when no model adapter resolves. */
  isSphere?: boolean;
  /** Model node id when this prop is model-backed. */
  nodeId?: string | null;
}

export interface PropDeformationFXOptions {
  device: GPUDevice;
  maxProps?: number;
  minSpeed?: number;
  modelAdapter?: DeformModelAdapter;
}

export class PropDeformationFX {
  readonly device: GPUDevice;
  readonly maxProps: number;
  readonly minSpeed: number;
  private modelAdapter?: DeformModelAdapter;
  private deformedProps = new Map<number, DeformedBuiltinGeom>();
  private deformedModels = new Map<number, DeformedModelState>();

  constructor(options: PropDeformationFXOptions) {
    this.device = options.device;
    this.maxProps = options.maxProps ?? 64;
    this.minSpeed = options.minSpeed ?? 6;
    this.modelAdapter = options.modelAdapter;
  }

  getBuiltin(entityId: number): DeformedBuiltinGeom | undefined { return this.deformedProps.get(entityId); }
  getModel(entityId: number): DeformedModelState | undefined { return this.deformedModels.get(entityId); }
  builtinCount(): number { return this.deformedProps.size; }
  modelCount(): number { return this.deformedModels.size; }
  keys(): number[] { return [...this.deformedProps.keys(), ...this.deformedModels.keys()]; }
  has(entityId: number): boolean { return this.deformedProps.has(entityId) || this.deformedModels.has(entityId); }

  /** Dent a deformable prop. `point`/`dir` are world space; `speed` drives
   *  crater size/depth. Returns true when geometry changed. */
  deformProp(entityId: number, target: PropDeformTarget, point: Vec3, dir: Vec3, speed: number): boolean {
    const scale = target.scale || 1;
    const depthL = Math.min(Math.max(speed - this.minSpeed, 0) * 0.025, 0.6);
    if (depthL <= 0) return false;
    const radiusL = Math.min(0.05 + depthL * 0.5, 0.32);
    const [lx, ly, lz] = worldPointToLocal(point, target.pos, target.quat, scale);
    const [dx, dy, dz] = worldDirToLocal(dir, target.quat);
    if (target.nodeId && this.modelAdapter) {
      return this.deformModelProp(entityId, target.nodeId, lx, ly, lz, dx, dy, dz, radiusL, depthL);
    }
    return this.deformBuiltinProp(entityId, target.isSphere === true, lx, ly, lz, dx, dy, dz, radiusL, depthL);
  }

  /** Drop state and destroy GPU buffers for one prop (removal/slot reuse). */
  clear(entityId: number): void {
    const g = this.deformedProps.get(entityId);
    if (g) {
      g.vb.destroy();
      g.ib.destroy();
      this.deformedProps.delete(entityId);
    }
    this.deformedModels.delete(entityId);
  }

  dispose(): void {
    const keys = [...this.deformedProps.keys()];
    for (let i = 0; i < keys.length; i++) this.clear(keys[i]);
    this.deformedModels.clear();
  }

  private deformBuiltinProp(
    entityId: number, isSphere: boolean,
    lx: number, ly: number, lz: number,
    dx: number, dy: number, dz: number,
    radiusL: number, depthL: number,
  ): boolean {
    const device = this.device;
    let g = this.deformedProps.get(entityId);
    if (!g) {
      if (this.deformedProps.size >= this.maxProps) return false;
      const cg = cubeGeo();
      const sg = sphereGeo();
      const verts = isSphere ? new Float32Array(sg.vertices) : new Float32Array(cg.verts);
      const indices = new Uint16Array(isSphere ? sg.indices : cg.indices);
      const vb = device.createBuffer({
        label: `game-world-deform-prop-${entityId}`,
        size: verts.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(vb, 0, verts as Float32Array<ArrayBuffer>);
      const ib = device.createBuffer({
        label: `game-world-deform-prop-${entityId}-idx`,
        size: indices.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(ib, 0, indices as Uint16Array<ArrayBuffer>);
      const { groups, dirs } = buildWeldGroups(verts, 8, 5);
      g = { vb, ib, verts, orig: new Float32Array(verts), groups, dirs, indices, holeVerts: new Uint8Array(verts.length / 8), isSphere, indexCount: indices.length };
      this.deformedProps.set(entityId, g);
    }
    const BMIN: Vec3 = [-0.5, -0.5, -0.5];
    const BMAX: Vec3 = [0.5, 0.5, 0.5];
    const capL = Math.max(radiusL, depthL * 1.3);
    const exitT = rayExitT(lx, ly, lz, dx, dy, dz, BMIN, BMAX);
    const punchThrough = Number.isFinite(exitT) && depthL >= exitT * 0.5;
    const touched = dentCarve(g.verts, g.orig, 8, g.groups, g.dirs, lx, ly, lz, dx, dy, dz, radiusL, depthL, capL, punchThrough ? g.holeVerts : null);
    const touchedExit = punchThrough
      ? dentCarve(g.verts, g.orig, 8, g.groups, g.dirs, lx + dx * exitT, ly + dy * exitT, lz + dz * exitT, -dx, -dy, -dz, radiusL * 0.85, depthL, capL, g.holeVerts)
      : false;
    if (!touched && !touchedExit) return false;
    if (punchThrough) {
      const live = compactHoleIndices(g.indices, g.indexCount, g.holeVerts);
      if (live !== g.indexCount) {
        g.indexCount = live;
        const bytes = live * 2;
        if (bytes % 4 === 0) {
          device.queue.writeBuffer(g.ib, 0, g.indices.subarray(0, live) as Uint16Array<ArrayBuffer>);
        } else {
          const padded = new Uint8Array(Math.ceil(bytes / 4) * 4);
          padded.set(new Uint8Array(g.indices.buffer, g.indices.byteOffset, bytes));
          device.queue.writeBuffer(g.ib, 0, padded);
        }
      }
    }
    rebuildNormals(g.verts, 8, 5, g.indices.subarray(0, g.indexCount));
    device.queue.writeBuffer(g.vb, 0, g.verts as Float32Array<ArrayBuffer>);
    return true;
  }

  private deformModelProp(
    entityId: number, nodeId: string,
    lx: number, ly: number, lz: number,
    dx: number, dy: number, dz: number,
    radiusL: number, depthL: number,
  ): boolean {
    if (!this.modelAdapter) return false;
    let st = this.deformedModels.get(entityId);
    if (!st) {
      const model = this.modelAdapter.getModel(nodeId);
      if (!model || this.deformedModels.size >= this.maxProps) return false;
      let bmin: Vec3 = model.bounds ? [...model.bounds.min] : [Infinity, Infinity, Infinity];
      let bmax: Vec3 = model.bounds ? [...model.bounds.max] : [-Infinity, -Infinity, -Infinity];
      if (!model.bounds) {
        for (let mi = 0; mi < model.meshes.length; mi++) {
          const m = model.meshes[mi];
          for (let v = 0; v < m.vertexCount; v++) {
            for (let a = 0; a < 3; a++) {
              const c = m.vertices[v * 6 + a];
              if (c < bmin[a]) bmin[a] = c;
              if (c > bmax[a]) bmax[a] = c;
            }
          }
        }
      }
      st = {
        nodeId,
        boundsMin: bmin,
        boundsMax: bmax,
        meshScale: Math.max(bmax[0] - bmin[0], bmax[1] - bmin[1], bmax[2] - bmin[2]) || 1,
        meshes: model.meshes.map((m) => {
          const verts = new Float32Array(m.vertices);
          const { groups, dirs } = buildWeldGroups(verts, 6, 3);
          return {
            verts,
            orig: new Float32Array(m.vertices),
            groups,
            dirs,
            interleaved: new Float32Array(m.vertexCount * 11),
            uvs: m.uvs,
            colors: m.colors,
            indices: m.indices.slice(),
            holeVerts: new Uint8Array(m.vertexCount),
            indexCount: m.indices.length,
            vertexCount: m.vertexCount,
          };
        }),
      };
      this.deformedModels.set(entityId, st);
    }
    const radius = radiusL * st.meshScale;
    const depth = depthL * st.meshScale;
    const exitT = rayExitT(lx, ly, lz, dx, dy, dz, st.boundsMin, st.boundsMax);
    const punchThrough = Number.isFinite(exitT) && depth >= exitT * 0.5;
    const cap = Math.max(radius, depth * 1.3);
    let changed = false;
    for (let i = 0; i < st.meshes.length; i++) {
      const m = st.meshes[i];
      const touched = dentCarve(m.verts, m.orig, 6, m.groups, m.dirs, lx, ly, lz, dx, dy, dz, radius, depth, cap, punchThrough ? m.holeVerts : null);
      const touchedExit = punchThrough
        ? dentCarve(m.verts, m.orig, 6, m.groups, m.dirs, lx + dx * exitT, ly + dy * exitT, lz + dz * exitT, -dx, -dy, -dz, radius * 0.85, depth, cap, m.holeVerts)
        : false;
      if (!touched && !touchedExit) continue;
      changed = true;
      if (punchThrough) {
        const live = compactHoleIndices(m.indices, m.indexCount, m.holeVerts);
        if (live !== m.indexCount) {
          m.indexCount = live;
          this.modelAdapter.updateIndexBuffer(nodeId, i, m.indices, live);
        }
      }
      rebuildNormals(m.verts, 6, 3, m.indices.subarray(0, m.indexCount));
      for (let v = 0; v < m.vertexCount; v++) {
        const src = v * 6, dst = v * 11;
        m.interleaved[dst] = m.verts[src]; m.interleaved[dst + 1] = m.verts[src + 1]; m.interleaved[dst + 2] = m.verts[src + 2];
        m.interleaved[dst + 3] = m.verts[src + 3]; m.interleaved[dst + 4] = m.verts[src + 4]; m.interleaved[dst + 5] = m.verts[src + 5];
        m.interleaved[dst + 6] = m.uvs ? m.uvs[v * 2] : 0; m.interleaved[dst + 7] = m.uvs ? m.uvs[v * 2 + 1] : 0;
        m.interleaved[dst + 8] = m.colors ? m.colors[v * 3] : 1; m.interleaved[dst + 9] = m.colors ? m.colors[v * 3 + 1] : 1; m.interleaved[dst + 10] = m.colors ? m.colors[v * 3 + 2] : 1;
      }
      this.modelAdapter.updateVertexBuffer(nodeId, i, m.interleaved);
    }
    return changed;
  }
}

function worldPointToLocal(point: Vec3, pos: Vec3, quat: Quat, scale: number): Vec3 {
  const [rx, ry, rz, rw] = quat;
  const l = Math.sqrt(rx * rx + ry * ry + rz * rz + rw * rw) || 1;
  const ux = -rx / l, uy = -ry / l, uz = -rz / l, us = rw / l;
  const uu = ux * ux + uy * uy + uz * uz;
  const ss = us * us - uu;
  const dx = point[0] - pos[0], dy = point[1] - pos[1], dz = point[2] - pos[2];
  const dot = ux * dx + uy * dy + uz * dz;
  const cx = uy * dz - uz * dy, cy = uz * dx - ux * dz, cz = ux * dy - uy * dx;
  return [
    (2 * dot * ux + ss * dx + 2 * us * cx) / scale,
    (2 * dot * uy + ss * dy + 2 * us * cy) / scale,
    (2 * dot * uz + ss * dz + 2 * us * cz) / scale,
  ];
}

function worldDirToLocal(dir: Vec3, quat: Quat): Vec3 {
  const [rx, ry, rz, rw] = quat;
  const l = Math.sqrt(rx * rx + ry * ry + rz * rz + rw * rw) || 1;
  const ux = -rx / l, uy = -ry / l, uz = -rz / l, us = rw / l;
  const uu = ux * ux + uy * uy + uz * uz;
  const ss = us * us - uu;
  const dot = ux * dir[0] + uy * dir[1] + uz * dir[2];
  const cx = uy * dir[2] - uz * dir[1], cy = uz * dir[0] - ux * dir[2], cz = ux * dir[1] - uy * dir[0];
  let x = 2 * dot * ux + ss * dir[0] + 2 * us * cx;
  let y = 2 * dot * uy + ss * dir[1] + 2 * us * cy;
  let z = 2 * dot * uz + ss * dir[2] + 2 * us * cz;
  const dl = Math.sqrt(x * x + y * y + z * z) || 1;
  x /= dl; y /= dl; z /= dl;
  return [x, y, z];
}
