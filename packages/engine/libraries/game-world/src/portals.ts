// ============================================================================
// Portal math — shared between the sim worker (placement + traversal) and the
// renderer (virtual-camera views + portal surface drawing).
//
// A portal is an elliptical aperture lying on a surface tangent plane. Its
// local frame is right-handed: +X = right, +Y = up (the ellipse's major axis),
// +Z = the outward surface normal (the side you look into / walk out of).
// `quat` rotates local frame axes into world space.
//
// Transit: an entity crossing portal A's front face exits portal B's front
// face under the rigid transform T = M_B · RotY(π) · M_A⁻¹. The 180° flip
// about the portal-local Y makes "into A's face" read as "out of B's face"
// (and mirrors the local X coordinate, matching Portal's behavior).
// ============================================================================

import { mat4 } from "wgpu-matrix";

export type { Vec3, Quat } from "./types";
import type { Quat, Vec3 } from "./types";

/** Ellipse aperture half-extents (meters). Portal-sized: 1.2w × 2.2h. */
export const PORTAL_HALF_W = 0.6;
export const PORTAL_HALF_H = 1.1;

/** Portal channel indices — blue is primary fire, orange is secondary. */
export const PORTAL_BLUE = 0;
export const PORTAL_ORANGE = 1;

/** Linear-space rim/glow colors, indexed by channel (blue, orange). */
export const PORTAL_COLORS: [Vec3, Vec3] = [
  [0.16, 0.45, 1.0],
  [1.0, 0.48, 0.1],
];

/** Max distance the portal gun's placement raycast reaches. */
export const PORTAL_MAX_RANGE = 200;

/**
 * A portal glued to a dynamic prop instead of static world geometry.
 * `pos`/`quat` on the def then hold the most recent RESOLVED world pose —
 * both sides re-resolve from the prop's transform each tick/frame.
 */
export interface PortalAnchor {
  /** Entity id of the host prop (slotIdx + 1). */
  entityId: number;
  /** Portal center in the prop's local frame. */
  localPos: Vec3;
  /** Portal frame in the prop's local frame (= propRot⁻¹ ⊗ worldQuat). */
  localQuat: Quat;
}

export interface PortalDef {
  /** World-space portal center (pushed ~2cm off the host surface). */
  pos: Vec3;
  /** Local frame (right, up, normal) as columns → world, as a quaternion. */
  quat: Quat;
  /** Set when the portal rides a prop — pos/quat are the resolved cache. */
  anchor?: PortalAnchor;
}

// ── Quaternion helpers (xyzw) ──

export function quatConj(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

/** Hamilton product a ⊗ b — applies b's rotation first, then a's. */
export function quatMul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatRotateVec(q: Quat, v: Vec3): Vec3 {
  const [qx, qy, qz, qw] = q;
  const [x, y, z] = v;
  // t = 2 * q.xyz × v
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  // v' = v + qw * t + q.xyz × t
  return [
    x + qw * tx + qy * tz - qz * ty,
    y + qw * ty + qz * tx - qx * tz,
    z + qw * tz + qx * ty - qy * tx,
  ];
}

/** Build a unit quaternion from an orthonormal basis (columns: right, up, fwd). */
export function quatFromBasis(right: Vec3, up: Vec3, fwd: Vec3): Quat {
  // Rotation matrix (row-major): rows[i] = (right[i], up[i], fwd[i]).
  const m00 = right[0], m01 = up[0], m02 = fwd[0];
  const m10 = right[1], m11 = up[1], m12 = fwd[1];
  const m20 = right[2], m21 = up[2], m22 = fwd[2];
  const trace = m00 + m11 + m22;
  let x = 0, y = 0, z = 0, w = 1;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    w = s / 4;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    w = (m21 - m12) / s;
    x = s / 4;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = s / 4;
    z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = s / 4;
  }
  const l = Math.hypot(x, y, z, w) || 1;
  return [x / l, y / l, z / l, w / l];
}

// ── Portal frame helpers ──

export function portalRight(p: PortalDef): Vec3 {
  return quatRotateVec(p.quat, [1, 0, 0]);
}

export function portalUp(p: PortalDef): Vec3 {
  return quatRotateVec(p.quat, [0, 1, 0]);
}

/** Outward surface normal (the side the portal face is visible/usable from). */
export function portalNormal(p: PortalDef): Vec3 {
  return quatRotateVec(p.quat, [0, 0, 1]);
}

/**
 * Build the portal frame quaternion from a surface normal + an up hint.
 * For walls the up hint is +Y (portal stands upright); for floors/ceilings the
 * hint is the shooter's horizontal aim direction (the aperture's "top" points
 * away from the player, like Portal).
 */
export function portalQuatFromNormal(normal: Vec3, upHint: Vec3): Quat {
  const n = normalize3(normal);
  // Project the hint onto the plane; fall back to world X if degenerate.
  let ux = upHint[0] - n[0] * dot3(upHint, n);
  let uy = upHint[1] - n[1] * dot3(upHint, n);
  let uz = upHint[2] - n[2] * dot3(upHint, n);
  let ul = Math.hypot(ux, uy, uz);
  if (ul < 1e-4) {
    ux = 1; uy = 0; uz = 0;
    ux -= n[0] * n[0]; uy -= n[0] * n[1]; uz -= n[0] * n[2];
    ul = Math.hypot(ux, uy, uz) || 1;
  }
  const up: Vec3 = [ux / ul, uy / ul, uz / ul];
  const right: Vec3 = normalize3(cross3(up, n));
  const upOrtho: Vec3 = cross3(n, right);
  return quatFromBasis(right, upOrtho, n);
}

export function normalize3(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

export function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

// ── Transit transform ──

/** 180° rotation about the portal-local Y axis: (-x, y, -z). */
const FLIP_Y: Quat = [0, 1, 0, 0];

/**
 * Rotation that carries an entity/camera "through src, out dst":
 * R = qDst ⊗ flipY ⊗ qDst-conj... = qDst ⊗ flipY ⊗ conj(qSrc).
 * Entering along -n_src exits along +n_dst; the local X coordinate mirrors.
 */
export function portalTransitQuat(src: PortalDef, dst: PortalDef): Quat {
  return quatMul(quatMul(dst.quat, FLIP_Y), quatConj(src.quat));
}

/** Transform a world-space point through the portal pair (src → dst). */
export function portalTransformPoint(src: PortalDef, dst: PortalDef, p: Vec3): Vec3 {
  const r = portalTransitQuat(src, dst);
  const local = quatRotateVec(r, [p[0] - src.pos[0], p[1] - src.pos[1], p[2] - src.pos[2]]);
  return [dst.pos[0] + local[0], dst.pos[1] + local[1], dst.pos[2] + local[2]];
}

/** Rotate a world-space direction through the portal pair (src → dst). */
export function portalTransformDir(src: PortalDef, dst: PortalDef, d: Vec3): Vec3 {
  return quatRotateVec(portalTransitQuat(src, dst), d);
}

/** Prepend the portal transit rotation to an entity's world orientation. */
export function portalTransformQuat(src: PortalDef, dst: PortalDef, q: Quat): Quat {
  return quatMul(portalTransitQuat(src, dst), q);
}

// ── Aperture test ──

/**
 * Express a world point in the portal's local aperture coordinates.
 * Returns [u, v, s]: u = along right, v = along up, s = along the normal
 * (positive = front/visible side).
 */
export function portalLocalPoint(p: PortalDef, point: Vec3): Vec3 {
  const d: Vec3 = [point[0] - p.pos[0], point[1] - p.pos[1], point[2] - p.pos[2]];
  const iq = quatConj(p.quat);
  const l = quatRotateVec(iq, d);
  return [l[0], l[1], l[2]];
}

/** True when (u, v) local coords fall inside the (optionally shrunk) ellipse. */
export function insidePortalAperture(u: number, v: number, shrink = 1): boolean {
  const a = PORTAL_HALF_W * shrink;
  const b = PORTAL_HALF_H * shrink;
  return (u * u) / (a * a) + (v * v) / (b * b) < 1;
}

// ── Portal view camera (renderer) ──

export interface PortalViewCamera {
  /** Virtual camera pose: the real camera pushed through src → dst. */
  position: Vec3;
  target: Vec3;
  up: Vec3;
  /** Column-major 4x4 matrices. `proj` is oblique-clipped at the exit plane. */
  view: Float32Array;
  proj: Float32Array;
  viewProj: Float32Array;
  /** Inverse of the CLEAN (non-oblique) viewProj — for infinite-distance
   *  lookups like the sky's ray reconstruction, where the rewritten near
   *  plane would corrupt the unprojected directions. */
  invViewProjClean: Float32Array;
}

/**
 * The camera that sees "through" portal `src`: take the real camera pose,
 * apply the src→dst transit transform (eye lands behind dst's surface looking
 * outward), then oblique-clip at dst's plane pushed `clipEps` toward its
 * front side. The epsilon keeps the host surface (coplanar with the aperture)
 * from filling the view at depth 0 — it reads as the portal's "hole".
 */
export function portalViewCamera(
  src: PortalDef,
  dst: PortalDef,
  camPos: Vec3,
  camTarget: Vec3,
  camUp: Vec3,
  fovDeg: number,
  aspect: number,
  near: number,
  far: number,
  clipEps = 0.05,
): PortalViewCamera {
  const position = portalTransformPoint(src, dst, camPos);
  const fwd = portalTransformDir(src, dst, [
    camTarget[0] - camPos[0],
    camTarget[1] - camPos[1],
    camTarget[2] - camPos[2],
  ]);
  const up = portalTransformDir(src, dst, camUp);
  const target: Vec3 = [position[0] + fwd[0], position[1] + fwd[1], position[2] + fwd[2]];
  const view = mat4.lookAt(position, target, up);
  const proj = mat4.perspective((fovDeg * Math.PI) / 180, aspect, near, far);
  const invViewProjClean = mat4.invert(mat4.multiply(proj, view));
  const n = portalNormal(dst);
  const d = -(n[0] * dst.pos[0] + n[1] * dst.pos[1] + n[2] * dst.pos[2]) - clipEps;
  obliqueNearPlane(proj, view, [n[0], n[1], n[2], d]);
  return { position, target, up, view, proj, viewProj: mat4.multiply(proj, view), invViewProjClean };
}

/**
 * Rewrite `proj`'s near-plane row so it clips at the world-space plane
 * `planeWorld` (nx, ny, nz, d; keeps n·p + d > 0). Standard oblique
 * near-plane trick — column-major mat4 layout (wgpu-matrix).
 */
export function obliqueNearPlane(
  proj: Float32Array,
  view: Float32Array,
  planeWorld: [number, number, number, number],
): void {
  // World → view: C_view = V⁻ᵀ · C_world = columns of V⁻¹ dotted with C.
  const invView = mat4.invert(view);
  const cv = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    cv[i] = invView[i * 4] * planeWorld[0] + invView[i * 4 + 1] * planeWorld[1]
      + invView[i * 4 + 2] * planeWorld[2] + invView[i * 4 + 3] * planeWorld[3];
  }
  // C_clip = P⁻ᵀ · C_view — pick the frustum corner opposite the plane.
  const invProj = mat4.invert(proj);
  const cc = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    cc[i] = invProj[i * 4] * cv[0] + invProj[i * 4 + 1] * cv[1]
      + invProj[i * 4 + 2] * cv[2] + invProj[i * 4 + 3] * cv[3];
  }
  const sx = cc[0] >= 0 ? 1 : -1;
  const sy = cc[1] >= 0 ? 1 : -1;
  // q = P⁻¹ · (sx, sy, 1, 1) — view-space far corner.
  const q = [
    invProj[0] * sx + invProj[4] * sy + invProj[8] + invProj[12],
    invProj[1] * sx + invProj[5] * sy + invProj[9] + invProj[13],
    invProj[2] * sx + invProj[6] * sy + invProj[10] + invProj[14],
    invProj[3] * sx + invProj[7] * sy + invProj[11] + invProj[15],
  ];
  // wgpu depth is 0..1: points on C must land at z=0 → row3 = s·C_view, and
  // the far corner q must land at z=w → s·C·q = -q.z.
  const s = -q[2] / (cv[0] * q[0] + cv[1] * q[1] + cv[2] * q[2] + cv[3] * q[3]);
  proj[2] = cv[0] * s;
  proj[6] = cv[1] * s;
  proj[10] = cv[2] * s;
  proj[14] = cv[3] * s;
}
