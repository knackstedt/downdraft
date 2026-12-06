import { describe, expect, test } from "bun:test";
import type { BodyDesc, ColliderDesc, PhysicsBackend } from "./interface";
import { auditStaticBoxBindings, defineStaticBox, defineStaticYawBox, quatFromYawArray, spawnStaticBoxes, staticBoxCorners, staticBoxTransformMatches, staticBoxWireframe } from "./static-geometry";

describe("static box geometry", () => {
  test("spawns physics bodies from the exact render-authored transform", () => {
    const bodies: Array<{ desc: BodyDesc; entity: unknown }> = [];
    const colliders: ColliderDesc[] = [];
    const backend = {
      createBody: (_realm: number, desc: BodyDesc, entity: never) => {
        bodies.push({ desc, entity });
        return { id: bodies.length, realmId: 1, entity };
      },
      addCollider: (_body: never, desc: ColliderDesc) => {
        colliders.push(desc);
        return colliders.length;
      },
    } as unknown as PhysicsBackend;

    const spec = defineStaticYawBox([10, 2, 30], [2, 4, 8], Math.PI / 2, { key: "test.box", friction: 0.7 });
    const [binding] = spawnStaticBoxes(backend, 1, [spec], () => ({ index: 99, generation: 0 }));
    expect(binding?.colliderId).toBe(1);
    expect(bodies[0]?.desc.position).toEqual([10, 2, 30]);
    expect(bodies[0]?.desc.rotation?.[1]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(bodies[0]?.desc.rotation?.[3]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(colliders[0]?.shape).toEqual({ type: "box", halfExtents: [1, 2, 4] });
    expect(colliders[0]?.friction).toBe(0.7);
    expect(staticBoxTransformMatches(spec, bodies[0]!.desc.position, bodies[0]!.desc.rotation, [2, 4, 8])).toBe(true);
    (backend as unknown as { getPosition(): number[]; getRotation(): number[] }).getPosition = () => [10, 2, 30];
    (backend as unknown as { getPosition(): number[]; getRotation(): number[] }).getRotation = () => spec.rotation;
    expect(auditStaticBoxBindings(backend, [binding!]).mismatches).toEqual([]);
  });

  test("uses the same yaw rotation convention as the engine's planar forward vector", () => {
    const spec = defineStaticBox([0, 0, 0], [2, 2, 4], quatFromYawArray(Math.PI / 2));
    const corners = staticBoxCorners(spec);
    // Local +z half length is 2; yaw +90° maps it to world +x. The box's
    // local x extent still contributes the ±1 z coordinate.
    expect(corners.some((c) => Math.abs(c[0] - 2) < 1e-5 && Math.abs(c[2] - 1) < 1e-5)).toBe(true);
    expect(corners.some((c) => Math.abs(c[0] - 2) < 1e-5 && Math.abs(c[2] + 1) < 1e-5)).toBe(true);
    // Local -z half length maps to world -x.
    expect(corners.some((c) => Math.abs(c[0] + 2) < 1e-5 && Math.abs(c[2] - 1) < 1e-5)).toBe(true);
    expect(staticBoxWireframe(spec)).toHaveLength(12);
  });

  test("rejects invalid boxes instead of silently creating invisible colliders", () => {
    expect(() => defineStaticBox([0, 0, 0], [1, 0, 1])).toThrow();
    expect(() => defineStaticBox([0, 0, 0], [1, 1, 1], [0, 0, 0, 0])).toThrow();
  });
});
