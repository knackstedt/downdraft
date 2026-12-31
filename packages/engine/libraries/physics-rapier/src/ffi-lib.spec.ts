// ffi-lib.spec.ts — exercises the native Rapier cdylib through
// RapierFfiBackend (PhysicsLib over bun:ffi). Requires the native lib:
//   cd packages/engine/libraries/physics-native/native && cargo build
//
// Covers: realm/body/collider lifecycle, stepping + awake readback, raw
// scalar paths, raycast/shapecast, contacts, character controller, joints,
// and the batched write/impulse ABI.

import { RealmTier } from "@downdraft/engine/physics";
import type { PhysicsRealmConfig } from "@downdraft/engine/physics/interface";
import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RapierFfiBackend } from "./ffi-backend";

const _dir = dirname(fileURLToPath(import.meta.url));
const LIB_CANDIDATES = [
  join(_dir, "..", "..", "physics-native", "native", "target", "release", "libdowndraft_physics.so"),
  join(_dir, "..", "..", "physics-native", "native", "target", "debug", "libdowndraft_physics.so"),
];
const LIB_OK = LIB_CANDIDATES.some(existsSync);

function realmConfig(overrides: Partial<PhysicsRealmConfig> = {}): PhysicsRealmConfig {
  return {
    id: 0,
    name: "test",
    tier: RealmTier.Near,
    gravity: [0, -9.81, 0],
    tierConfig: { tickFrequency: 1, solverIterations: 4, promoteThreshold: 0, demoteThreshold: 0, demoteDwellTime: 0 },
    ...overrides,
  };
}

const entity = (index: number) => ({ index, generation: 0 });

describe.skipIf(!LIB_OK)("RapierFfiBackend (native cdylib)", () => {
  let backend: RapierFfiBackend;

  beforeAll(async () => {
    backend = new RapierFfiBackend();
    await backend.init();
  });

  it("falls under gravity and reports via raw getters", () => {
    backend.createRealm(realmConfig());
    const body = backend.createBody(0, {
      type: "dynamic",
      position: [0, 10, 0],
      rotation: [0, 0, 0, 1],
      mass: 1,
    }, entity(1));
    backend.addCollider(body, { shape: { type: "sphere", radius: 0.5 }, density: 1 });

    backend.setIntegrationDt(0, 1 / 60);
    for (let i = 0; i < 4; i++) backend.step(0, 1 / 60);

    const vel: [number, number, number] = [0, 0, 0];
    backend.getLinearVelocityRaw(body, vel);
    expect(vel[1]).toBeLessThan(-0.5);

    const pos: [number, number, number] = [0, 0, 0];
    backend.getTranslationRaw(body, pos);
    expect(pos[1]).toBeLessThan(10);
    expect(pos[1]).toBeGreaterThan(9);
  });

  it("rests a dynamic box on a static floor and reports contacts", () => {
    const b2 = new RapierFfiBackend();
    // init() is cheap — lib is cached process-wide
    return b2.init().then(() => {
      b2.createRealm(realmConfig());
      const floor = b2.createBody(0, { type: "static", position: [0, 0, 0], rotation: [0, 0, 0, 1] }, entity(0));
      b2.addCollider(floor, { shape: { type: "box", halfExtents: [10, 0.5, 10] } });
      // canSleep: false — getContacts iterates the island manager's ACTIVE set
      // (WASM parity), and under rapier 0.36 the box sleeps well before step
      // 120, which would leave zero active bodies to report contacts for.
      const box = b2.createBody(0, { type: "dynamic", position: [0, 3, 0], rotation: [0, 0, 0, 1], mass: 1, canSleep: false }, entity(1));
      b2.addCollider(box, { shape: { type: "box", halfExtents: [0.5, 0.5, 0.5] }, density: 1 });

      b2.setIntegrationDt(0, 1 / 60);
      for (let i = 0; i < 120; i++) b2.step(0, 1 / 60);

      const pos: [number, number, number] = [0, 0, 0];
      b2.getTranslationRaw(box, pos);
      // Box half 0.5 on floor top 0.5 → rests near y≈1.0
      expect(pos[1]).toBeGreaterThan(0.8);
      expect(pos[1]).toBeLessThan(1.3);

      const contacts = b2.getContacts(0);
      expect(contacts.length).toBeGreaterThan(0);
      const c = contacts[0];
      const pair = [c.entityA.index, c.entityB.index].sort();
      expect(pair).toEqual([0, 1]);
      expect(Math.abs(c.normal[1])).toBeGreaterThan(0.9);
      expect(c.penetrationDepth).toBeGreaterThanOrEqual(0);
      b2.destroy();
    });
  });

  it("raycasts and reports the hit entity", () => {
    const b3 = new RapierFfiBackend();
    return b3.init().then(() => {
      b3.createRealm(realmConfig());
      const floor = b3.createBody(0, { type: "static", position: [0, 0, 0], rotation: [0, 0, 0, 1] }, entity(5));
      b3.addCollider(floor, { shape: { type: "box", halfExtents: [10, 0.5, 10] } });

      // Queries read the broad-phase as of the last step — colliders inserted
      // since then are not visible until a step integrates them (matches the
      // WASM backend, where the query pipeline only updates inside step()).
      b3.setIntegrationDt(0, 1 / 60);
      b3.step(0, 1 / 60);

      const hit = b3.raycast(0, [0, 5, 0], [0, -1, 0], 20);
      expect(hit).not.toBeNull();
      expect(hit!.entity.index).toBe(5);
      expect(hit!.distance).toBeGreaterThan(4);
      expect(hit!.distance).toBeLessThan(5);
      expect(hit!.point[1]).toBeCloseTo(0.5, 1);

      const miss = b3.raycast(0, [0, 5, 0], [0, 1, 0], 20);
      expect(miss).toBeNull();

      const excluded = b3.raycast(0, [0, 5, 0], [0, -1, 0], 20, { excludeEntity: entity(5) });
      expect(excluded).toBeNull();
      b3.destroy();
    });
  });

  it("enumerates awake bodies via readAwakeBodyStates", () => {
    const b4 = new RapierFfiBackend();
    return b4.init().then(() => {
      b4.createRealm(realmConfig());
      for (let i = 0; i < 8; i++) {
        const b = b4.createBody(0, {
          type: "dynamic", position: [i * 2, 10 + i, 0], rotation: [0, 0, 0, 1], mass: 1,
        }, entity(i));
        b4.addCollider(b, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
      }
      b4.setIntegrationDt(0, 1 / 60);
      b4.step(0, 1 / 60);

      const ids = new Uint32Array(16);
      const out = new Float32Array(16 * 10);
      const n = b4.readAwakeBodyStates(0, ids, out, 16);
      expect(n).toBe(8);
      // Every awake body fell a bit
      const seen = new Set<number>();
      for (let i = 0; i < n; i++) {
        seen.add(ids[i]);
        expect(out[i * 10 + 1]).toBeLessThan(10 + ids[i] * 1 + 1); // y below spawn + slack
        expect(out[i * 10 + 8]).toBeLessThan(0); // vy < 0
      }
      expect(seen.size).toBe(8);
      b4.destroy();
    });
  });

  it("applyBodyWrites pushes pos/quat/velocities in one call", () => {
    const b5 = new RapierFfiBackend();
    return b5.init().then(async () => {
      b5.createRealm(realmConfig());
      const b = b5.createBody(0, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1], mass: 1 }, entity(3));
      b5.addCollider(b, { shape: { type: "sphere", radius: 0.5 }, density: 1 });

      const lib = await (await import("./ffi-lib")).loadFfiPhysicsLib();
      const ids = new Int32Array([b.id]);
      const states = new Float32Array([1, 2, 3, 0, 0, 0, 1, 4, 5, 6, 0, 0, 0]);
      lib.applyBodyWrites(0, ids, states, 1, true);

      const pos: [number, number, number] = [0, 0, 0];
      b5.getTranslationRaw(b, pos);
      expect(pos).toEqual([1, 2, 3]);
      const vel: [number, number, number] = [0, 0, 0];
      b5.getLinearVelocityRaw(b, vel);
      expect(vel).toEqual([4, 5, 6]);
      b5.destroy();
    });
  });

  it("kinematic character controller moves and reports grounded", () => {
    const b6 = new RapierFfiBackend();
    return b6.init().then(() => {
      b6.createRealm(realmConfig());
      const floor = b6.createBody(0, { type: "static", position: [0, 0, 0], rotation: [0, 0, 0, 1] }, entity(0));
      b6.addCollider(floor, { shape: { type: "box", halfExtents: [10, 0.5, 10] } });

      const handle = b6.createCharacterController(0, {
        offset: [0, 0.05, 0],
        radius: 0.3,
        halfHeight: 0.6,
        slide: true,
        autostep: { enabled: true, minWidth: 0.2, maxHeight: 0.4 },
        maxSlope: Math.PI / 4,
        minSlopeSlide: Math.PI / 3,
        snapToGround: 0.3,
        applyImpulsesToDynamicBodies: false,
        parentless: { position: [0, 2, 0] },
      }, entity(9));

      b6.setIntegrationDt(0, 1 / 60);
      // characterMove computes but does NOT apply movement (WASM parity) —
      // the caller applies effectiveMovement to the collider each frame.
      const pos: [number, number, number] = [0, 2, 0];
      let last = b6.characterMove(handle, [0, -0.1, 0], 1 / 60);
      for (let i = 0; i < 120; i++) {
        b6.step(0, 1 / 60);
        last = b6.characterMove(handle, [0.05, -0.1, 0], 1 / 60);
        pos[0] += last.effectiveMovement[0];
        pos[1] += last.effectiveMovement[1];
        pos[2] += last.effectiveMovement[2];
        b6.setCharacterColliderPosition(handle, pos);
      }
      expect(last.grounded).toBe(true);
      // Capsule (hh 0.6 + r 0.3) resting on floor top 0.5 → center ≈ 1.45
      expect(pos[1]).toBeGreaterThan(1.2);
      expect(pos[1]).toBeLessThan(1.8);
      expect(last.effectiveMovement[0]).toBeGreaterThan(0);
      b6.destroy();
    });
  });

  it("round-trips parentless character controller positions", () => {
    const b6c = new RapierFfiBackend();
    return b6c.init().then(() => {
      b6c.createRealm(realmConfig());
      const handle = b6c.createCharacterController(0, {
        offset: [0, 0.05, 0],
        radius: 0.3,
        halfHeight: 0.6,
        slide: true,
        autostep: { enabled: true, minWidth: 0.2, maxHeight: 0.4 },
        maxSlope: Math.PI / 4,
        minSlopeSlide: Math.PI / 3,
        snapToGround: 0.3,
        applyImpulsesToDynamicBodies: false,
        parentless: { position: [0, 2, 0] },
      }, entity(30));
      b6c.setCharacterColliderPosition(handle, [3, 4, 5]);

      const snapshot = b6c.serializeRealm(0);
      b6c.setCharacterColliderPosition(handle, [9, 9, 9]);
      b6c.deserializeRealm(0, snapshot);
      const restored = JSON.parse(new TextDecoder().decode(b6c.serializeRealm(0))) as {
        controllers: Array<{ position?: [number, number, number] }>;
      };
      expect(restored.controllers[0]?.position).toEqual([3, 4, 5]);
      b6c.destroy();
    });
  });

  it("creates and destroys a spherical joint", () => {
    const b7 = new RapierFfiBackend();
    return b7.init().then(() => {
      b7.createRealm(realmConfig());
      const a = b7.createBody(0, { type: "dynamic", position: [0, 5, 0], rotation: [0, 0, 0, 1], mass: 1 }, entity(1));
      b7.addCollider(a, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
      const c = b7.createBody(0, { type: "dynamic", position: [0, 4, 0], rotation: [0, 0, 0, 1], mass: 1 }, entity(2));
      b7.addCollider(c, { shape: { type: "sphere", radius: 0.5 }, density: 1 });

      const jid = b7.createJoint(0, a, c, {
        type: "cone-twist",
        anchorA: [0, -0.5, 0],
        anchorB: [0, 0.5, 0],
      });
      expect(jid).toBeGreaterThan(0);

      b7.setIntegrationDt(0, 1 / 60);
      for (let i = 0; i < 30; i++) b7.step(0, 1 / 60);

      // Bodies should have stayed linked (child didn't free-fall far)
      const pa: [number, number, number] = [0, 0, 0];
      const pb: [number, number, number] = [0, 0, 0];
      b7.getTranslationRaw(a, pa);
      b7.getTranslationRaw(c, pb);
      const dy = pa[1] - pb[1];
      expect(Math.abs(dy)).toBeLessThan(2.5);

      b7.destroyJoint(0, jid);
      b7.destroy();
    });
  });

  it("round-trips realm snapshots through host-side serialization", () => {
    const b8 = new RapierFfiBackend();
    return b8.init().then(() => {
      b8.createRealm(realmConfig());
      const body = b8.createBody(0, {
        type: "dynamic",
        position: [0, 5, 0],
        rotation: [0, 0, 0, 1],
        mass: 1,
        canSleep: false,
      }, entity(20));
      b8.addCollider(body, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
      b8.setLinearVelocity(body, [1, 2, 3]);
      b8.setAngularVelocity(body, [0.25, 0.5, 0.75]);

      const snapshot = b8.serializeRealm(0);
      expect(snapshot.byteLength).toBeGreaterThan(0);

      b8.setIntegrationDt(0, 1 / 60);
      for (let i = 0; i < 10; i++) b8.step(0, 1 / 60);
      const expectedPosition = b8.getPosition(body);
      const expectedVelocity = b8.getLinearVelocity(body);

      const extra = b8.createBody(0, { type: "dynamic", position: [4, 5, 0], rotation: [0, 0, 0, 1], mass: 1 }, entity(21));
      b8.addCollider(extra, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
      b8.setPosition(body, [9, 9, 9]);
      b8.deserializeRealm(0, snapshot);

      expect(b8.getPosition(body)).toEqual([0, 5, 0]);
      expect(b8.getLinearVelocity(body)).toEqual([1, 2, 3]);
      for (let i = 0; i < 10; i++) b8.step(0, 1 / 60);
      const actualPosition = b8.getPosition(body);
      const actualVelocity = b8.getLinearVelocity(body);
      for (let i = 0; i < 3; i++) {
        expect(actualPosition[i]).toBeCloseTo(expectedPosition[i], 4);
        expect(actualVelocity[i]).toBeCloseTo(expectedVelocity[i], 4);
      }

      b8.step(0, 1 / 60);
      const extraHit = b8.raycast(0, [4, 8, 0], [0, -1, 0], 20);
      expect(extraHit).toBeNull();
      b8.destroy();
    });
  });

  it("drives a raycast vehicle over a static floor", () => {
    const b8 = new RapierFfiBackend();
    return b8.init().then(() => {
      b8.createRealm(realmConfig());
      const floor = b8.createBody(0, { type: "static", position: [0, 0, 0], rotation: [0, 0, 0, 1] }, entity(9));
      b8.addCollider(floor, { shape: { type: "box", halfExtents: [30, 0.5, 30] }, friction: 1 });
      const chassis = b8.createBody(0, {
        type: "dynamic",
        position: [0, 1.1, 0],
        rotation: [0, 0, 0, 1],
        mass: 900,
        canSleep: false,
        angularDamping: 2,
      }, entity(10));
      b8.addCollider(chassis, { shape: { type: "box", halfExtents: [0.85, 0.28, 1.8] }, density: 1 });

      const vehicle = b8.createVehicle(chassis, { upAxis: 1, forwardAxis: 2 });
      const wheelDesc = (x: number, z: number) => ({
        chassisConnection: [x, -0.2, z] as [number, number, number],
        direction: [0, -1, 0] as [number, number, number],
        axle: [-1, 0, 0] as [number, number, number],
        suspensionRestLength: 0.35,
        radius: 0.28,
        maxSuspensionTravel: 0.18,
        suspensionStiffness: 38,
        suspensionCompression: 2.2,
        suspensionDamping: 3.4,
        maxSuspensionForce: 30000,
        frictionSlip: 9,
        sideFrictionStiffness: 1.4,
      });
      const wheels = [wheelDesc(0.8, 1.15), wheelDesc(-0.8, 1.15), wheelDesc(0.8, -1.15), wheelDesc(-0.8, -1.15)]
        .map((d) => b8.vehicleAddWheel(vehicle, d));
      expect(wheels).toEqual([0, 1, 2, 3]);

      b8.setIntegrationDt(0, 1 / 60);
      for (let i = 0; i < 180; i++) {
        for (let wi = 0; wi < wheels.length; wi++) {
          const w = wheels[wi]!;
          b8.vehicleSetWheelInput(vehicle, w, { engineForce: 1800, steering: w < 2 ? 0.04 : 0 });
        }
        b8.vehicleUpdate(vehicle, 1 / 60);
        b8.step(0, 1 / 60);
      }

      const pos: [number, number, number] = [0, 0, 0];
      b8.getTranslationRaw(chassis, pos);
      const state = b8.vehicleWheelState(vehicle, 0);
      expect(state).not.toBeNull();
      expect(Math.abs(pos[2])).toBeGreaterThan(2);
      expect(Math.abs(b8.vehicleSpeed(vehicle))).toBeGreaterThan(1);
      b8.destroy();
    });
  });
});
