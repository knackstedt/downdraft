// ============================================================================
// static-geometry.ts — single-source oriented-box geometry for render+physics.
//
// Apps frequently duplicate static collision boxes once for the renderer and
// once for physics. That duplication is how visible meshes and colliders drift
// apart. StaticBoxGeometry is deliberately renderer-neutral: author the box
// once, render exactly these fields, and spawn exactly these fields into the
// physics backend.
// ============================================================================

import type { Entity } from "../ecs/entity";
import type { ColliderDesc, PhysicsBackend, PhysicsBody } from "./interface";

export type Vec3Tuple = [number, number, number];
export type QuatTuple = [number, number, number, number];

export interface StaticBoxGeometry {
  /** Stable semantic key for audits/debug UI ("perimeter.west", "building.12", ...). */
  key?: string;
  /** World-space center. Renderers and physics must both consume this field. */
  center: Vec3Tuple;
  /** Full extents (width/height/depth), not half-extents. */
  size: Vec3Tuple;
  /** World-space orientation quaternion [x,y,z,w]. */
  rotation: QuatTuple;
  friction?: number;
  restitution?: number;
  sensor?: boolean;
  collisionGroups?: number;
  solverGroups?: number;
  /** Renderer/game metadata. Opaque to physics. */
  userData?: unknown;
}

export interface StaticBoxBinding {
  spec: StaticBoxGeometry;
  entity: Entity;
  body: PhysicsBody;
  colliderId: number;
  colliderDesc: ColliderDesc;
}

export interface StaticBoxAuditIssue {
  key: string;
  expected: unknown;
  actual: unknown;
}

export interface StaticBoxAuditReport {
  count: number;
  mismatches: StaticBoxAuditIssue[];
}

export const STATIC_BOX_IDENTITY: QuatTuple = [0, 0, 0, 1];

export function quatFromYawArray(rotY: number): QuatTuple {
  return [0, Math.sin(rotY / 2), 0, Math.cos(rotY / 2)];
}

export function normalizeQuatArray(q: readonly number[]): QuatTuple {
  const len = Math.hypot(q[0] ?? 0, q[1] ?? 0, q[2] ?? 0, q[3] ?? 0);
  if (!Number.isFinite(len) || len < 1e-12) throw new Error("Static box rotation is not a valid quaternion");
  return [(q[0] ?? 0) / len, (q[1] ?? 0) / len, (q[2] ?? 0) / len, (q[3] ?? 0) / len];
}

export function quatRotateArray(q: readonly number[], v: readonly number[]): Vec3Tuple {
  const qx = q[0] ?? 0, qy = q[1] ?? 0, qz = q[2] ?? 0, qw = q[3] ?? 1;
  const x = v[0] ?? 0, y = v[1] ?? 0, z = v[2] ?? 0;
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  return [
    x + qw * tx + qy * tz - qz * ty,
    y + qw * ty + qz * tx - qx * tz,
    z + qw * tz + qx * ty - qy * tx,
  ];
}

/** Hamilton product a ⊗ b — applies b first, then a. */
export function quatMultiplyArray(a: readonly number[], b: readonly number[]): QuatTuple {
  const ax = a[0] ?? 0, ay = a[1] ?? 0, az = a[2] ?? 0, aw = a[3] ?? 1;
  const bx = b[0] ?? 0, by = b[1] ?? 0, bz = b[2] ?? 0, bw = b[3] ?? 1;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** Define a box with normalized rotation and copied tuples. */
export function defineStaticBox(
  center: readonly number[],
  size: readonly number[],
  rotation: readonly number[] = STATIC_BOX_IDENTITY,
  extra: Omit<StaticBoxGeometry, "center" | "size" | "rotation"> = {},
): StaticBoxGeometry {
  const spec: StaticBoxGeometry = {
    ...extra,
    center: [center[0] ?? 0, center[1] ?? 0, center[2] ?? 0],
    size: [size[0] ?? 0, size[1] ?? 0, size[2] ?? 0],
    rotation: normalizeQuatArray(rotation),
  };
  assertStaticBoxValid(spec);
  return spec;
}

/** Convenience helper for the common yaw-only static box. */
export function defineStaticYawBox(
  center: readonly number[],
  size: readonly number[],
  rotY = 0,
  extra: Omit<StaticBoxGeometry, "center" | "size" | "rotation"> = {},
): StaticBoxGeometry {
  return defineStaticBox(center, size, quatFromYawArray(rotY), extra);
}

export function assertStaticBoxValid(spec: StaticBoxGeometry): void {
  const label = spec.key ?? "static box";
  const tuples = [
    ["center", spec.center],
    ["size", spec.size],
  ] as const;
  for (let i = 0; i < tuples.length; i++) {
    const [name, v] = tuples[i]!;
    if (!v.every(Number.isFinite)) throw new Error(`${label}: non-finite ${name}`);
  }
  if (spec.size[0] <= 0 || spec.size[1] <= 0 || spec.size[2] <= 0) {
    throw new Error(`${label}: size must be positive, got ${spec.size.join("×")}`);
  }
  const qlen = Math.hypot(spec.rotation[0], spec.rotation[1], spec.rotation[2], spec.rotation[3]);
  if (!Number.isFinite(qlen) || qlen < 1e-12) throw new Error(`${label}: invalid rotation quaternion`);
  // Do not silently normalize a hand-authored spec here: the renderer may
  // already have consumed the unnormalized value. Fail fast instead — callers
  // should construct specs through defineStaticBox/defineStaticYawBox.
  if (Math.abs(qlen - 1) > 2e-4) throw new Error(`${label}: rotation quaternion is not normalized (|q|=${qlen})`);
}

/** Convert the canonical full-extents box into the physics collider desc. */
export function staticBoxColliderDesc(spec: StaticBoxGeometry): ColliderDesc {
  assertStaticBoxValid(spec);
  return {
    shape: { type: "box", halfExtents: [spec.size[0] / 2, spec.size[1] / 2, spec.size[2] / 2] },
    friction: spec.friction,
    restitution: spec.restitution,
    sensor: spec.sensor,
    collisionGroups: spec.collisionGroups,
    solverGroups: spec.solverGroups,
  };
}

/**
 * Spawn static boxes exactly as authored. `entityFor` is app-owned because
 * entity id allocation is app/ECS-specific. Each box is one static body with
 * one collider; that keeps broadphase ownership/simple auditing explicit.
 */
export function spawnStaticBoxes(
  backend: PhysicsBackend,
  realmId: number,
  boxes: readonly StaticBoxGeometry[],
  entityFor: (spec: StaticBoxGeometry, index: number) => Entity,
): StaticBoxBinding[] {
  const out: StaticBoxBinding[] = [];
  for (let i = 0; i < boxes.length; i++) {
    const spec = boxes[i]!;
    assertStaticBoxValid(spec);
    const entity = entityFor(spec, i);
    const body = backend.createBody(realmId, {
      type: "static",
      position: [...spec.center],
      rotation: [...spec.rotation],
    }, entity);
    const colliderDesc = staticBoxColliderDesc(spec);
    const colliderId = backend.addCollider(body, colliderDesc);
    if (colliderId < 0) throw new Error(`${spec.key ?? `static box ${i}`}: backend rejected collider`);
    out.push({ spec, entity, body, colliderId, colliderDesc });
  }
  return out;
}

/**
 * Audit live backend body transforms against the canonical authored boxes.
 * Use this in dev/tests/MCP tools; do not assume a successfully-created body
 * implies the transform conversion was correct.
 */
export function auditStaticBoxBindings(
  backend: PhysicsBackend,
  bindings: readonly StaticBoxBinding[],
  tolerance = 1e-4,
): StaticBoxAuditReport {
  const mismatches: StaticBoxAuditIssue[] = [];
  for (let bi = 0; bi < bindings.length; bi++) {
    const binding = bindings[bi]!;
    const spec = binding.spec;
    const center = backend.getPosition(binding.body);
    const rotation = backend.getRotation(binding.body);
    const shape = binding.colliderDesc.shape;
    const size = shape.type === "box"
      ? [shape.halfExtents[0] * 2, shape.halfExtents[1] * 2, shape.halfExtents[2] * 2]
      : [NaN, NaN, NaN];
    if (!staticBoxTransformMatches(spec, center, rotation, size, tolerance)) {
      mismatches.push({
        key: spec.key ?? "unnamed",
        expected: { center: spec.center, rotation: spec.rotation, size: spec.size },
        actual: { center, rotation, size },
      });
    }
  }
  return { count: bindings.length, mismatches };
}

/** Eight world-space corners of a canonical box. Useful for debug wireframes/tests. */
export function staticBoxCorners(spec: StaticBoxGeometry): Vec3Tuple[] {
  assertStaticBoxValid(spec);
  const hx = spec.size[0] / 2, hy = spec.size[1] / 2, hz = spec.size[2] / 2;
  const out: Vec3Tuple[] = [];
  const xs = [-hx, hx], ys = [-hy, hy], zs = [-hz, hz];
  for (let xi = 0; xi < xs.length; xi++) for (let yi = 0; yi < ys.length; yi++) for (let zi = 0; zi < zs.length; zi++) {
    const r = quatRotateArray(spec.rotation, [xs[xi]!, ys[yi]!, zs[zi]!]);
    out.push([spec.center[0] + r[0], spec.center[1] + r[1], spec.center[2] + r[2]]);
  }
  return out;
}

const EDGE_LOCAL: Array<[Vec3Tuple, Vec3Tuple]> = [
  [[-1, -1, -1], [1, -1, -1]], [[1, -1, -1], [1, 1, -1]], [[1, 1, -1], [-1, 1, -1]], [[-1, 1, -1], [-1, -1, -1]],
  [[-1, -1, 1], [1, -1, 1]], [[1, -1, 1], [1, 1, 1]], [[1, 1, 1], [-1, 1, 1]], [[-1, 1, 1], [-1, -1, 1]],
  [[-1, -1, -1], [-1, -1, 1]], [[1, -1, -1], [1, -1, 1]], [[1, 1, -1], [1, 1, 1]], [[-1, 1, -1], [-1, 1, 1]],
];

/** Twelve world-space box edges as endpoint pairs, for physics-debug wireframes. */
export function staticBoxWireframe(spec: StaticBoxGeometry): Array<[Vec3Tuple, Vec3Tuple]> {
  const hx = spec.size[0] / 2, hy = spec.size[1] / 2, hz = spec.size[2] / 2;
  return EDGE_LOCAL.map(([a, b]) => [a, b].map((p) => {
    const r = quatRotateArray(spec.rotation, [p[0] * hx, p[1] * hy, p[2] * hz]);
    return [spec.center[0] + r[0], spec.center[1] + r[1], spec.center[2] + r[2]] as Vec3Tuple;
  }) as [Vec3Tuple, Vec3Tuple]);
}

/** Exact-ish tuple comparison for audits. Default tolerance handles f32 roundoff. */
export function staticBoxTransformMatches(
  spec: StaticBoxGeometry,
  center: readonly number[],
  rotation: readonly number[],
  size: readonly number[],
  tolerance = 1e-4,
): boolean {
  const close = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => Math.abs(v - (b[i] ?? NaN)) <= tolerance);
  const rotSame = close(spec.rotation, rotation)
    || close(spec.rotation, rotation.map((v) => -v)); // q and -q are the same orientation
  return close(spec.center, center) && close(spec.size, size) && rotSame;
}
