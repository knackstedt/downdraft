import { describe, expect, test } from "bun:test";
import { WaveGrid } from "./wave-grid";
import { ImpactSystem } from "./impact-system";
import { buildWeldGroups, compactHoleIndices, dentCarve, rebuildNormals } from "./mesh-deform";
import { portalLocalPoint, portalQuatFromNormal, portalTransformPoint, type PortalDef } from "./portals";
import { decodeSnapshot, encodeSnapshot } from "./session-codec";

function flatMask(n: number): Float32Array { return new Float32Array(n).fill(1); }

describe("WaveGrid", () => {
  test("disturb deposits energy and step propagates bounded waves", () => {
    const nx = 8, nz = 8;
    const w = new WaveGrid(nx, nz, flatMask((nx + 1) * (nz + 1)), 0.98);
    w.disturb(0.5, 0.5, 0.2, 0.2);
    const before = w.sample(0.5, 0.5);
    expect(before).toBeGreaterThan(0.05);
    for (let i = 0; i < 5; i++) w.step();
    const after = w.sample(0.5, 0.5);
    expect(Number.isFinite(after)).toBe(true);
    expect(Math.abs(after)).toBeLessThanOrEqual(0.8);
  });
});

describe("ImpactSystem", () => {
  test("velocity-change impact damages HP and destroys at zero", () => {
    const destroyed: number[] = [];
    const hpWrites: number[] = [];
    const sys = new ImpactSystem({
      getRotation: () => [0, 0, 0, 1],
      writeSquish: () => {},
      writeHp: (_id, hp) => hpWrites.push(hp),
      destroy: (id) => destroyed.push(id),
      emitDeformed: () => {},
    });
    sys.add({ entityId: 7, mass: 1, hp: 10 });
    sys.endTick();
    sys.commitVelocities([{ entityId: 7, velocity: [0, 0, 0] }]);
    sys.processVelocities([{ entityId: 7, velocity: [0, -20, 0] }]);
    expect(destroyed).toEqual([7]);
    expect(hpWrites.at(-1)).toBe(0);
  });

  test("user-driven velocity marks are immune for one tick", () => {
    const destroyed: number[] = [];
    const sys = new ImpactSystem({
      getRotation: () => [0, 0, 0, 1], writeSquish: () => {}, writeHp: () => {},
      destroy: (id) => destroyed.push(id), emitDeformed: () => {},
    });
    sys.add({ entityId: 1, mass: 1, hp: 10 });
    sys.endTick();
    sys.commitVelocities([{ entityId: 1, velocity: [0, 0, 0] }]);
    sys.markNoDamage(1);
    sys.processVelocities([{ entityId: 1, velocity: [20, 0, 0] }]);
    expect(destroyed).toEqual([]);
  });

  test("contact emits deformation event above threshold", () => {
    const dents: Array<{ entityId: number; speed: number }> = [];
    const sys = new ImpactSystem({
      getRotation: () => [0, 0, 0, 1], writeSquish: () => {}, writeHp: () => {},
      destroy: () => {}, emitDeformed: (d) => dents.push({ entityId: d.entityId, speed: d.speed }),
    });
    sys.add({ entityId: 1, mass: 1, deformable: true });
    sys.commitVelocities([{ entityId: 1, velocity: [0, -10, 0] }]);
    sys.processContacts([{ entityA: { index: 0 }, entityB: { index: 999 }, normal: [0, -1, 0], points: [[0, 0, 0]] }]);
    expect(dents.length).toBe(1);
    expect(dents[0].entityId).toBe(1);
  });
});

describe("mesh deformation utilities", () => {
  test("dentCarve moves vertices and compaction removes hole triangles", () => {
    // Tiny two-triangle square, pos3+nrm3 stride.
    const verts = new Float32Array([
      -0.5, 0, -0.5, 0, 1, 0,
       0.5, 0, -0.5, 0, 1, 0,
       0.5, 0,  0.5, 0, 1, 0,
      -0.5, 0,  0.5, 0, 1, 0,
    ]);
    const orig = new Float32Array(verts);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const { groups, dirs } = buildWeldGroups(verts, 6, 3);
    const holes = new Uint8Array(4);
    const touched = dentCarve(verts, orig, 6, groups, dirs, 0, 0, 0, 0, -1, 0, 1.2, 0.2, 1, holes);
    expect(touched).toBe(true);
    expect(verts[1]).toBeLessThan(0);
    rebuildNormals(verts, 6, 3, indices);
    holes.fill(1);
    expect(compactHoleIndices(indices, indices.length, holes)).toBe(0);
  });
});

describe("portal math", () => {
  test("transform maps entry points through paired apertures", () => {
    const a: PortalDef = { pos: [0, 1, 0], quat: portalQuatFromNormal([0, 1, 0], [1, 0, 0]) };
    const b: PortalDef = { pos: [10, 1, 0], quat: portalQuatFromNormal([0, 1, 0], [1, 0, 0]) };
    const out = portalTransformPoint(a, b, [0, 1.01, 0]);
    expect(out[0]).toBeCloseTo(10, 4);
    const local = portalLocalPoint(a, [0, 1.01, 0]);
    expect(local[2]).toBeCloseTo(0.01, 4);
  });
});

describe("session snapshot codec", () => {
  test("round-trips entities, removals, and players", () => {
    const frame = encodeSnapshot(1, 3, 42, [{
      entityId: 2, type: 0, pos: [1, 2, 3], rot: [0, 0, 0, 1], scale: 1,
      vel: [4, 5, 6], health: 7, maxHealth: 8, flags: 9, propFlags: 10,
      burn: 0.5, squishAmount: 0.2, squishAxis: -2,
    }], [4, 5], [{ pid: 1, pos: [0, 1, 0], yaw: 0.5, vel: [1, 0, 0], stateBits: 3, health: 90, maxHealth: 100, inputSeq: 12 }]);
    const snap = decodeSnapshot(frame)!;
    expect(snap.worldId).toBe(3);
    expect(snap.tick).toBe(42);
    expect(snap.upserts[0].entityId).toBe(2);
    expect(snap.upserts[0].squishAxis).toBe(-2);
    expect(snap.removes).toEqual([4, 5]);
    expect(snap.players[0].inputSeq).toBe(12);
  });
});
