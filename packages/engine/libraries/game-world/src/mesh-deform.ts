// ============================================================================
// CPU mesh-deformation utilities for destructible/deformable props.
//
// The functions are deliberately renderer-agnostic: they mutate interleaved
// vertex arrays in place, compact punch-through indices, and rebuild smooth
// normals. GPU renderers upload the mutated buffers with their own layout.
// ============================================================================

/** Group vertex indices that share the same position — welded copies (cube
 *  face corners, UV seams) must receive identical displacement or the mesh
 *  splits open along seams. Also returns per-group inward displacement
 *  directions (negated normalized average of original normals). */
export function buildWeldGroups(
  verts: Float32Array, stride: number, nrmOff: number,
): { groups: number[][]; dirs: Float32Array } {
  const map = new Map<string, number[]>();
  for (let i = 0, v = 0; i < verts.length; i += stride, v++) {
    const key = `${Math.round(verts[i] * 1e4)},${Math.round(verts[i + 1] * 1e4)},${Math.round(verts[i + 2] * 1e4)}`;
    const g = map.get(key);
    if (g) g.push(v);
    else map.set(key, [v]);
  }
  const groups = [...map.values()];
  const dirs = new Float32Array(groups.length * 3);
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    let ax = 0, ay = 0, az = 0;
    g.forEach((v) => {
      const o = v * stride + nrmOff;
      ax += verts[o]; ay += verts[o + 1]; az += verts[o + 2];
    });
    const l = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
    dirs[gi * 3] = -ax / l; dirs[gi * 3 + 1] = -ay / l; dirs[gi * 3 + 2] = -az / l;
  }
  return { groups, dirs };
}

/** Carve a crater into the mesh at (cx,cy,cz), displacing welded vertex
 *  groups along their own inward surface normals. Mesh-local space. Returns
 *  true when at least one vertex moved. */
export function dentCarve(
  verts: Float32Array, orig: Float32Array, stride: number,
  groups: number[][], dirs: Float32Array,
  cx: number, cy: number, cz: number,
  wx: number, wy: number, wz: number,
  radius: number, depth: number, cap: number,
  holeVerts: Uint8Array | null,
): boolean {
  const rimW = Math.max(radius * 0.35, 1e-4);
  const inner = radius - rimW;
  const lipR = radius * 1.35;
  const lipDepth = depth * 0.08;
  let touched = false;
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const i = g[0] * stride;
    const ox = verts[i] - cx, oy = verts[i + 1] - cy, oz = verts[i + 2] - cz;
    const d = Math.sqrt(ox * ox + oy * oy + oz * oz);
    let push: number;
    if (d < inner) push = depth;
    else if (d < radius) push = depth * (radius - d) / rimW;
    else if (d < lipR) push = -lipDepth * (1 - (d - radius) / (lipR - radius));
    else continue;
    const face = Math.max(0,
      dirs[gi * 3] * wx + dirs[gi * 3 + 1] * wy + dirs[gi * 3 + 2] * wz);
    push *= face;
    if (push === 0) continue;
    if (holeVerts && d < inner && face >= 0.5) {
      g.forEach((v) => { holeVerts[v] = 1; });
    }
    let px = dirs[gi * 3] * push, py = dirs[gi * 3 + 1] * push, pz = dirs[gi * 3 + 2] * push;
    const cur = Math.sqrt(
      (verts[i] - orig[i]) ** 2 +
      (verts[i + 1] - orig[i + 1]) ** 2 +
      (verts[i + 2] - orig[i + 2]) ** 2);
    const cl = Math.sqrt(px * px + py * py + pz * pz);
    if (cur + cl > cap) {
      const s = (cap - cur) / cl;
      if (s <= 0) continue;
      px *= s; py *= s; pz *= s;
    }
    g.forEach((v) => {
      const o = v * stride;
      verts[o] += px; verts[o + 1] += py; verts[o + 2] += pz;
    });
    touched = true;
  }
  return touched;
}

/** Drop triangles whose three vertices are all hole-flagged, compacting the
 *  live prefix of `indices`. Returns the new live index count. */
export function compactHoleIndices(
  indices: Uint16Array | Uint32Array, indexCount: number, holeVerts: Uint8Array,
): number {
  let w = 0;
  for (let t = 0; t < indexCount; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    if (holeVerts[a] && holeVerts[b] && holeVerts[c]) continue;
    indices[w] = a; indices[w + 1] = b; indices[w + 2] = c; w += 3;
  }
  return w;
}

/** Distance along `dir` until the ray from `p` exits the axis-aligned box —
 *  used to place the exit crater of a punch-through dent. */
export function rayExitT(
  px: number, py: number, pz: number,
  dx: number, dy: number, dz: number,
  min: [number, number, number], max: [number, number, number],
): number {
  let t = Infinity;
  if (dx > 1e-6) t = Math.min(t, (max[0] - px) / dx);
  else if (dx < -1e-6) t = Math.min(t, (min[0] - px) / dx);
  if (dy > 1e-6) t = Math.min(t, (max[1] - py) / dy);
  else if (dy < -1e-6) t = Math.min(t, (min[1] - py) / dy);
  if (dz > 1e-6) t = Math.min(t, (max[2] - pz) / dz);
  else if (dz < -1e-6) t = Math.min(t, (min[2] - pz) / dz);
  return t;
}

/** Rebuild smooth vertex normals (at `nrmOff` within `stride`) from the
 *  triangle soup in `indices`, accumulating per-face normals per vertex. */
export function rebuildNormals(verts: Float32Array, stride: number, nrmOff: number, indices: Uint16Array | Uint32Array): void {
  const n = verts.length / stride;
  const acc = new Float32Array(n * 3);
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t], ib = indices[t + 1], ic = indices[t + 2];
    const ax = verts[ia * stride], ay = verts[ia * stride + 1], az = verts[ia * stride + 2];
    const e1x = verts[ib * stride] - ax, e1y = verts[ib * stride + 1] - ay, e1z = verts[ib * stride + 2] - az;
    const e2x = verts[ic * stride] - ax, e2y = verts[ic * stride + 1] - ay, e2z = verts[ic * stride + 2] - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    acc[ia * 3] += nx; acc[ia * 3 + 1] += ny; acc[ia * 3 + 2] += nz;
    acc[ib * 3] += nx; acc[ib * 3 + 1] += ny; acc[ib * 3 + 2] += nz;
    acc[ic * 3] += nx; acc[ic * 3 + 1] += ny; acc[ic * 3 + 2] += nz;
  }
  for (let i = 0; i < n; i++) {
    const nx = acc[i * 3], ny = acc[i * 3 + 1], nz = acc[i * 3 + 2];
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    const o = i * stride + nrmOff;
    verts[o] = nx / l; verts[o + 1] = ny / l; verts[o + 2] = nz / l;
  }
}

export function generateDeformSphere(radius: number, segments: number, rings: number): { vertices: Float32Array; indices: Uint16Array } {
  const verts: number[] = [];
  const idx: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const theta = (r / rings) * Math.PI;
    const sinT = Math.sin(theta), cosT = Math.cos(theta);
    for (let s = 0; s <= segments; s++) {
      const phi = (s / segments) * Math.PI * 2;
      const sinP = Math.sin(phi), cosP = Math.cos(phi);
      const x = radius * sinT * cosP;
      const y = radius * cosT;
      const z = radius * sinT * sinP;
      verts.push(x, y, z, s / segments, r / rings, sinT * cosP, cosT, sinT * sinP);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segments; s++) {
      const a = r * (segments + 1) + s;
      const b = a + segments + 1;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return { vertices: new Float32Array(verts), indices: new Uint16Array(idx) };
}

/** Subdivided cube in the toolkit's pos3+uv2+nrm3 layout. `cellUv` optionally
 *  maps each face into a 3×2 texture atlas cell matching the reference prop
 *  renderer; pass null for plain 0..1 UVs. */
export function buildDeformCube(div: number, atlasCellUv = true): { verts: Float32Array; indices: Uint16Array } {
  const AW = 0.25, AH = 0.25, HT = 0.5 / 512;
  const faces: Array<{
    n: [number, number, number]; cell: [number, number];
    c: [number, number, number]; gu: [number, number, number]; gv: [number, number, number];
  }> = [
    { n: [1, 0, 0],  cell: [0, 0], c: [0.5, -0.5, -0.5],  gu: [0, 1, 0],  gv: [0, 0, 1] },
    { n: [-1, 0, 0], cell: [1, 0], c: [-0.5, -0.5, 0.5],  gu: [0, 1, 0],  gv: [0, 0, -1] },
    { n: [0, 1, 0],  cell: [2, 0], c: [-0.5, 0.5, -0.5],  gu: [0, 0, 1],  gv: [1, 0, 0] },
    { n: [0, -1, 0], cell: [0, 1], c: [-0.5, -0.5, -0.5], gu: [1, 0, 0],  gv: [0, 0, 1] },
    { n: [0, 0, 1],  cell: [1, 1], c: [-0.5, -0.5, 0.5],  gu: [1, 0, 0],  gv: [0, 1, 0] },
    { n: [0, 0, -1], cell: [2, 1], c: [0.5, -0.5, -0.5],  gu: [-1, 0, 0], gv: [0, 1, 0] },
  ];
  const perFace = (div + 1) * (div + 1);
  const verts = new Float32Array(6 * perFace * 8);
  const indices = new Uint16Array(6 * div * div * 6);
  let vo = 0, io = 0, vbase = 0;
  faces.forEach((f) => {
    for (let t = 0; t <= div; t++) {
      for (let s = 0; s < div + 1; s++) {
        const su = s / div, tv = t / div;
        verts[vo++] = f.c[0] + f.gu[0] * su + f.gv[0] * tv;
        verts[vo++] = f.c[1] + f.gu[1] * su + f.gv[1] * tv;
        verts[vo++] = f.c[2] + f.gu[2] * su + f.gv[2] * tv;
        if (atlasCellUv) {
          verts[vo++] = f.cell[0] * AW + HT + su * (AW - 2 * HT);
          verts[vo++] = f.cell[1] * AH + HT + tv * (AH - 2 * HT);
        } else {
          verts[vo++] = su; verts[vo++] = tv;
        }
        verts[vo++] = f.n[0]; verts[vo++] = f.n[1]; verts[vo++] = f.n[2];
      }
    }
    for (let t = 0; t < div; t++) {
      for (let s = 0; s < div; s++) {
        const a = vbase + t * (div + 1) + s;
        const b = a + 1, d = a + (div + 1), c = d + 1;
        indices[io++] = a; indices[io++] = b; indices[io++] = c;
        indices[io++] = a; indices[io++] = c; indices[io++] = d;
      }
    }
    vbase += perFace;
  });
  return { verts, indices };
}
