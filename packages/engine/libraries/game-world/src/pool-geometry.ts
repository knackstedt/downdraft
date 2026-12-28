// ============================================================================
// Pool geometry builders — shared between the sim (trimesh colliders) and the
// renderer (lit vertex-colored meshes). Both sides build from the same
// LiquidBodyDef so physics and visuals can't drift.
// ============================================================================

import type { BasinBodyDef, CylinderBodyDef } from "./liquids";

export interface BuiltMesh {
  /** xyz triplets. */
  positions: Float32Array;
  /** xyz triplets (normalized). */
  normals: Float32Array;
  /** rgb triplets (0..1). */
  colors: Float32Array;
  indices: Uint32Array;
}

const FLOOR_COLOR: [number, number, number] = [0.62, 0.68, 0.72]; // pale pool tile
const WALL_COLOR: [number, number, number] = [0.75, 0.78, 0.8];
const COPING_COLOR: [number, number, number] = [0.85, 0.83, 0.78]; // rim lip

class MeshBuilder {
  pos: number[] = [];
  nrm: number[] = [];
  col: number[] = [];
  idx: number[] = [];

  vert(x: number, y: number, z: number, color: [number, number, number]): number {
    this.pos.push(x, y, z);
    this.nrm.push(0, 1, 0); // accumulated later
    this.col.push(...color);
    return this.pos.length / 3 - 1;
  }

  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
    // Accumulate face normal into each vertex (smooth shading over the basin).
    const p = this.pos, n = this.nrm;
    const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
    const bx = p[b * 3], by = p[b * 3 + 1], bz = p[b * 3 + 2];
    const cx = p[c * 3], cy = p[c * 3 + 1], cz = p[c * 3 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const ids = [a, b, c];
    for (let k = 0; k < 3; k++) {
      const i = ids[k];
      n[i * 3] += nx; n[i * 3 + 1] += ny; n[i * 3 + 2] += nz;
    }
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  build(): BuiltMesh {
    const n = this.nrm;
    for (let i = 0; i < n.length; i += 3) {
      const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
      n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
    }
    return {
      positions: new Float32Array(this.pos),
      normals: new Float32Array(n),
      colors: new Float32Array(this.col),
      indices: new Uint32Array(this.idx),
    };
  }
}

// ── In-ground basin (the varying-depth pool) ────────────────────────────────
// Builds: the depth-profiled floor grid, 4 interior walls rising from the
// floor edge to the rim (y=0), and a flat coping lip that overlaps the
// ground-plane hole edge so the seam never shows.

export function buildBasinMesh(def: BasinBodyDef, nx = 24, nz = 16): BuiltMesh {
  const b = new MeshBuilder();
  const w = def.x1 - def.x0, d = def.z1 - def.z0;
  const inset = def.wallInset;
  const fx0 = def.x0 + inset, fx1 = def.x1 - inset;
  const fz0 = def.z0 + inset, fz1 = def.z1 - inset;
  const rimY = 0.0;

  // Floor grid (y = -depthAt(u)). Vertices shared → smooth normals on the slope.
  const floorIdx: number[][] = [];
  for (let j = 0; j <= nz; j++) {
    const row: number[] = [];
    const v = j / nz;
    const z = fz0 + v * (fz1 - fz0);
    for (let i = 0; i <= nx; i++) {
      const u = i / nx;
      const x = fx0 + u * (fx1 - fx0);
      row.push(b.vert(x, -def.depthAt(u), z, FLOOR_COLOR));
    }
    floorIdx.push(row);
  }
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      b.quad(floorIdx[j][i], floorIdx[j + 1][i], floorIdx[j + 1][i + 1], floorIdx[j][i + 1]);
    }
  }

  // Interior walls: strip from each floor edge (y=-depth) up to rimY.
  // Winding chosen so normals face inward (toward basin center).
  const wall = (top: number[], bottom: number[]): void => {
    for (let i = 0; i < top.length - 1; i++) {
      b.quad(bottom[i], bottom[i + 1], top[i + 1], top[i]);
    }
  };
  const rimTopN: number[] = [], rimTopS: number[] = [], rimTopW: number[] = [], rimTopE: number[] = [];
  for (let i = 0; i <= nx; i++) {
    const u = i / nx, x = fx0 + u * (fx1 - fx0);
    rimTopN.push(b.vert(x, rimY, fz0, WALL_COLOR));
    rimTopS.push(b.vert(x, rimY, fz1, WALL_COLOR));
  }
  for (let j = 0; j <= nz; j++) {
    const v = j / nz, z = fz0 + v * (fz1 - fz0);
    rimTopW.push(b.vert(fx0, rimY, z, WALL_COLOR));
    rimTopE.push(b.vert(fx1, rimY, z, WALL_COLOR));
  }
  // wall(topEdge, bottomEdge) emits quad(bottom[i], bottom[i+1], top[i+1],
  // top[i]) — winding is chosen per edge so normals face the basin center.
  // North wall (z = fz0 edge): floor row j=0.
  wall(rimTopN, floorIdx[0]);
  // South wall (z = fz1 edge): floor row j=nz — reversed to face inward (-z).
  wall(floorIdx[nz], rimTopS);
  // West wall (x = fx0 edge): floor col i=0 — reversed to face inward (+x).
  wall(floorIdx.map((r) => r[0]), rimTopW);
  // East wall (x = fx1 edge): floor col i=nx — faces inward (-x).
  wall(rimTopE, floorIdx.map((r) => r[nx]));

  // Coping lip: flat ring at y≈0.02 bridging the wall rim to the outer hole
  // edge (x0..x1 / z0..z1). Covers the seam where the ground plane is cut.
  const cy = rimY + 0.03;
  const outN: number[] = [], outS: number[] = [], outW: number[] = [], outE: number[] = [];
  for (let i = 0; i <= nx; i++) {
    const u = i / nx;
    outN.push(b.vert(def.x0 + u * w, cy, def.z0, COPING_COLOR));
    outS.push(b.vert(def.x0 + u * w, cy, def.z1, COPING_COLOR));
  }
  for (let j = 0; j <= nz; j++) {
    const v = j / nz;
    outW.push(b.vert(def.x0, cy, def.z0 + v * d, COPING_COLOR));
    outE.push(b.vert(def.x1, cy, def.z0 + v * d, COPING_COLOR));
  }
  // Four flat quad strips bridging inner rim → outer hole edge. strip(a, b)
  // emits quad(a[i], a[i+1], b[i+1], b[i]); the argument order per edge is
  // chosen so all faces point up (+Y).
  const strip = (a: number[], c: number[]): void => {
    for (let i = 0; i < a.length - 1; i++) {
      b.quad(a[i], a[i + 1], c[i + 1], c[i]);
    }
  };
  strip(rimTopN, outN);   // north: inner rim → outer edge faces up
  strip(outS, rimTopS);   // south: reversed so it also faces up
  strip(outW, rimTopW);   // west: reversed
  strip(rimTopE, outE);   // east

  return b.build();
}

// ── Above-ground circular pool ──────────────────────────────────────────────
// Open-top cylinder wall + interior floor disc. Segments around the rim.

export function buildRoundPoolMesh(def: CylinderBodyDef, seg = 48): BuiltMesh {
  const b = new MeshBuilder();
  const ri = def.radius, ro = def.radius + def.wall;
  const top = def.wallTop, floor = def.floorY;

  const innerBot: number[] = [], innerTop: number[] = [];
  const outerBot: number[] = [], outerTop: number[] = [];
  const rimIn: number[] = [], rimOut: number[] = [];
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    innerBot.push(b.vert(def.cx + ca * ri, floor, def.cz + sa * ri, WALL_COLOR));
    innerTop.push(b.vert(def.cx + ca * ri, top, def.cz + sa * ri, WALL_COLOR));
    outerBot.push(b.vert(def.cx + ca * ro, 0, def.cz + sa * ro, COPING_COLOR));
    outerTop.push(b.vert(def.cx + ca * ro, top, def.cz + sa * ro, COPING_COLOR));
    rimIn.push(b.vert(def.cx + ca * ri, top, def.cz + sa * ri, COPING_COLOR));
    rimOut.push(b.vert(def.cx + ca * ro, top, def.cz + sa * ro, COPING_COLOR));
  }
  for (let i = 0; i < seg; i++) {
    // Inner wall faces inward.
    b.quad(innerBot[i], innerBot[i + 1], innerTop[i + 1], innerTop[i]);
    // Outer wall faces outward.
    b.quad(outerBot[i + 1], outerBot[i], outerTop[i], outerTop[i + 1]);
    // Rim cap faces up.
    b.quad(rimIn[i], rimIn[i + 1], rimOut[i + 1], rimOut[i]);
  }

  // Interior floor disc (triangle fan) at floorY.
  const center = b.vert(def.cx, floor, def.cz, FLOOR_COLOR);
  const ring: number[] = [];
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    ring.push(b.vert(def.cx + Math.cos(a) * ri, floor, def.cz + Math.sin(a) * ri, FLOOR_COLOR));
  }
  for (let i = 0; i < seg; i++) b.tri(center, ring[i + 1], ring[i]);

  return b.build();
}

// ── Liquid surface grids ────────────────────────────────────────────────────
// Planar grids over each body's surface. The renderer displaces y in the
// vertex shader; a uniform grid lets the wave sim map cells 1:1 to the
// r32float height texture.

export interface SurfaceGrid {
  /** Grid-space vertex positions: (u,v) 0..1 pairs. */
  uvs: Float32Array;
  indices: Uint16Array | Uint32Array;
  /** Cells along x / z. */
  nx: number;
  nz: number;
  /** World footprint rect the grid covers: [x0, z0, x1, z1]. */
  rect: [number, number, number, number];
  /** 1 inside the liquid footprint, 0 outside (masked cells pin the wave sim
   *  boundary and discard in the fragment shader). */
  mask: Float32Array;
}

export function buildSurfaceGrid(
  shape: BasinBodyDef | CylinderBodyDef,
  nx: number, nz: number,
): SurfaceGrid {
  let rect: [number, number, number, number];
  if (shape.shape === "basin") {
    const i = shape.wallInset;
    rect = [shape.x0 + i, shape.z0 + i, shape.x1 - i, shape.z1 - i];
  } else {
    rect = [shape.cx - shape.radius, shape.cz - shape.radius, shape.cx + shape.radius, shape.cz + shape.radius];
  }
  const uvs = new Float32Array((nx + 1) * (nz + 1) * 2);
  const mask = new Float32Array((nx + 1) * (nz + 1));
  for (let j = 0; j <= nz; j++) {
    for (let i = 0; i <= nx; i++) {
      const o = (j * (nx + 1) + i) * 2;
      const u = i / nx, v = j / nz;
      uvs[o] = u; uvs[o + 1] = v;
      const wx = rect[0] + u * (rect[2] - rect[0]);
      const wz = rect[1] + v * (rect[3] - rect[1]);
      if (shape.shape === "cylinder") {
        const dx = wx - shape.cx, dz = wz - shape.cz;
        mask[j * (nx + 1) + i] = dx * dx + dz * dz <= shape.radius * shape.radius ? 1 : 0;
      } else {
        mask[j * (nx + 1) + i] = 1;
      }
    }
  }
  const count = (nx + 1) * (nz + 1);
  const use32 = count > 65535;
  const indices = new (use32 ? Uint32Array : Uint16Array)(nx * nz * 6);
  let k = 0;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const a = j * (nx + 1) + i, b = a + 1, c = a + nx + 1, d = c + 1;
      indices[k++] = a; indices[k++] = b; indices[k++] = c;
      indices[k++] = b; indices[k++] = d; indices[k++] = c;
    }
  }
  return { uvs, indices, nx, nz, rect, mask };
}
