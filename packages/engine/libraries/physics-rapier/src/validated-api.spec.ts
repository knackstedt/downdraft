import type { PhysicsModuleConfig } from "@downdraft/engine";
import { RealmTier } from "@downdraft/engine";
import { UniversalPhysicsAPI } from "./api";
import { RapierPhysicsBackend } from "./backend";

const config: PhysicsModuleConfig = {
  gravity: [0, -9.81, 0],
  fixedDt: 1 / 60,
  maxCatchUpSteps: 5,
  stepBudgetMs: 12,
  maxEntities: 100,
  realmConfigs: {
    near: { tickFrequency: 1, solverIterations: 4, promoteThreshold: 50, demoteThreshold: 60, demoteDwellTime: 1 },
    mid: { tickFrequency: 2, solverIterations: 2, promoteThreshold: 120, demoteThreshold: 150, demoteDwellTime: 2 },
    far: { tickFrequency: 6, solverIterations: 1, promoteThreshold: Infinity, demoteThreshold: Infinity, demoteDwellTime: 5 },
  },
  nanSweepInterval: 10,
  nanSweepVelocityThreshold: 0.1,
  ccdTunnelingRatio: 0.5,
  snapshotInterval: 30,
  predictionMode: "server-authoritative",
  workerCount: 0,
  devMode: true,
  duplicateStatics: true,
};

async function makeAPI(): Promise<UniversalPhysicsAPI> {
  const backend = new RapierPhysicsBackend();
  await backend.init();
  return new UniversalPhysicsAPI(backend, config);
}

describe("UniversalPhysicsAPI (validated-api)", () => {
  it("should create and destroy a body", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    expect(body.id).toBeGreaterThan(0);
    api.destroyBody(body);
    api.destroy();
  });

  it("should reject NaN position in dev mode", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    expect(() => api.setPosition(body, [NaN, 0, 0])).toThrow();
    api.destroy();
  });

  it("should reject NaN velocity in dev mode", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    expect(() => api.setLinearVelocity(body, [NaN, 0, 0])).toThrow();
    api.destroy();
  });

  it("should reject degenerate quaternion in dev mode", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    expect(() => api.setRotation(body, [0, 0, 0, 0])).toThrow();
    api.destroy();
  });

  it("should reject non-positive mass for dynamic body", async () => {
    const api = await makeAPI();
    expect(() => api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1], mass: 0 })).toThrow();
    api.destroy();
  });

  it("should reject NaN in raycast origin", async () => {
    const api = await makeAPI();
    expect(() => api.raycast([NaN, 0, 0], [0, 1, 0], 100)).toThrow();
    api.destroy();
  });

  it("should reject NaN in applyImpulse", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    expect(() => api.applyImpulse(body, [NaN, 0, 0])).toThrow();
    api.destroy();
  });

  it("should return realm tier for a body", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    const tier = api.getRealmTier(body);
    expect(tier).toBeDefined();
    api.destroy();
  });

  it("should set and get position", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    api.setPosition(body, [1, 2, 3]);
    expect(api.getPosition(body)).toEqual([1, 2, 3]);
    api.destroy();
  });

  it("should set and get linear velocity", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    api.setLinearVelocity(body, [1, 2, 3]);
    expect(api.getLinearVelocity(body)).toEqual([1, 2, 3]);
    api.destroy();
  });

  it("should return stats", async () => {
    const api = await makeAPI();
    api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    const stats = api.getStats();
    expect(stats.bodyCount).toBeGreaterThan(0);
    expect(stats.realmCounts).toBeDefined();
    expect(typeof stats.overBudget).toBe("boolean");
    api.destroy();
  });

  it("should snapshot and restore", async () => {
    const api = await makeAPI();
    api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    const snapshot = api.snapshot();
    expect(snapshot).toBeInstanceOf(Uint8Array);
    expect(snapshot.length).toBeGreaterThan(0);
    expect(() => api.restore(snapshot)).not.toThrow();
    api.destroy();
  });

  it("should reproduce post-snapshot motion after restore", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 5, 0], rotation: [0, 0, 0, 1], mass: 1 });
    api.addCollider(body, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
    api.setLinearVelocity(body, [1, 2, 3]);
    api.setAngularVelocity(body, [0.25, 0.5, 0.75]);

    const snapshot = api.snapshot();
    for (let i = 0; i < 10; i++) api.stepNearRealm(1 / 60);
    const expectedPosition = api.getPosition(body);
    const expectedVelocity = api.getLinearVelocity(body);

    api.restore(snapshot);
    for (let i = 0; i < 10; i++) api.stepNearRealm(1 / 60);

    const actualPosition = api.getPosition(body);
    const actualVelocity = api.getLinearVelocity(body);
    for (let i = 0; i < 3; i++) {
      expect(actualPosition[i]).toBeCloseTo(expectedPosition[i], 5);
      expect(actualVelocity[i]).toBeCloseTo(expectedVelocity[i], 5);
    }
    api.destroy();
  });

  it("should restore mutable realm gravity", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 5, 0], rotation: [0, 0, 0, 1], mass: 1, canSleep: false });
    api.addCollider(body, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
    api.setGravity([0, -1, 0]);

    const snapshot = api.snapshot();
    for (let i = 0; i < 10; i++) api.stepNearRealm(1 / 60);
    const expectedY = api.getPosition(body)[1];

    api.setGravity([0, -20, 0]);
    api.restore(snapshot);
    for (let i = 0; i < 10; i++) api.stepNearRealm(1 / 60);
    expect(api.getPosition(body)[1]).toBeCloseTo(expectedY, 4);
    api.destroy();
  });

  it("should restore body state and remove post-snapshot bodies", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 5, 0], rotation: [0, 0, 0, 1], mass: 1 });
    api.addCollider(body, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
    api.setLinearVelocity(body, [1, 2, 3]);

    const snapshots = api.snapshot();
    expect(api.getStats().bodyCount).toBe(1);

    api.setPosition(body, [9, 9, 9]);
    api.setLinearVelocity(body, [0, 0, 0]);
    const extra = api.createBody({ index: 1, generation: 0 }, { type: "dynamic", position: [2, 5, 0], rotation: [0, 0, 0, 1], mass: 1 });
    api.addCollider(extra, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
    expect(api.getStats().bodyCount).toBe(2);

    api.restore(snapshots);
    expect(api.getStats().bodyCount).toBe(1);
    expect(api.getPosition(body)).toEqual([0, 5, 0]);
    expect(api.getLinearVelocity(body)).toEqual([1, 2, 3]);
    expect(() => api.stepNearRealm(1 / 60)).not.toThrow();
    api.destroy();
  });

  it("should restore duplicated static bodies", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "static", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    api.addCollider(body, { shape: { type: "box", halfExtents: [2, 0.5, 2] } });

    const snapshot = api.snapshot();
    api.destroyBody(body);
    expect(api.getStats().bodyCount).toBe(0);

    api.restore(snapshot);
    expect(api.getStats().bodyCount).toBe(1);
    expect(api.getPosition(body)).toEqual([0, 0, 0]);
    api.stepNearRealm(1 / 60);
    const hit = api.raycast([0, 3, 0], [0, -1, 0], 10);
    expect(hit).not.toBeNull();
    expect(hit!.entity).toEqual({ index: 0, generation: 0 });
    api.destroy();
  });

  it("should keep handles valid across tier transfer and restore tier membership", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1], mass: 1 });
    api.addCollider(body, { shape: { type: "sphere", radius: 0.5 }, density: 1 });
    const internals = api as unknown as {
      realmManager: {
        updateRealmMembership(playerCameras: ReadonlyArray<readonly [number, number, number]>, dt: number): void;
      };
    };

    api.setPosition(body, [100, 0, 0]);
    internals.realmManager.updateRealmMembership([[0, 0, 0]], 0.6);
    internals.realmManager.updateRealmMembership([[0, 0, 0]], 0.6);
    expect(api.getRealmTier(body)).toBe(RealmTier.Mid);
    api.setLinearVelocity(body, [1, 0, 0]);

    const snapshot = api.snapshot();
    api.setPosition(body, [0, 0, 0]);
    internals.realmManager.updateRealmMembership([[0, 0, 0]], 1 / 60);
    expect(api.getRealmTier(body)).toBe(RealmTier.Near);

    api.restore(snapshot);
    expect(api.getRealmTier(body)).toBe(RealmTier.Mid);
    expect(api.getPosition(body)).toEqual([100, 0, 0]);
    expect(api.getLinearVelocity(body)).toEqual([1, 0, 0]);
    api.destroy();
  });

  it("should never expose raw Rapier handles", async () => {
    const api = await makeAPI();
    const body = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    // PhysicsBody should only have id, realmId, entity — no raw handle
    expect(body).toHaveProperty("id");
    expect(body).toHaveProperty("realmId");
    expect(body).toHaveProperty("entity");
    expect(body).not.toHaveProperty("handle");
    api.destroy();
  });

  it("should extract contacts from WASM Rapier after step", async () => {
    const api = await makeAPI();
    // Two overlapping dynamic spheres
    const a = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    api.addCollider(a, { shape: { type: "sphere", radius: 1 } });
    const b = api.createBody({ index: 1, generation: 0 }, { type: "dynamic", position: [0.5, 0, 0], rotation: [0, 0, 0, 1] });
    api.addCollider(b, { shape: { type: "sphere", radius: 1 } });

    api.stepNearRealm(1 / 60);
    const contacts = api.getContacts();
    expect(contacts.length).toBeGreaterThan(0);
    // Contact should reference both entities
    const contact = contacts[0];
    const entities = [contact.entityA, contact.entityB];
    expect(entities).toContainEqual({ index: 0, generation: 0 });
    expect(entities).toContainEqual({ index: 1, generation: 0 });
    api.destroy();
  });

  it("should extract sensor intersections from WASM Rapier after step", async () => {
    const api = await makeAPI();
    // Sensor sphere overlapping a non-sensor sphere
    const a = api.createBody({ index: 0, generation: 0 }, { type: "dynamic", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    api.addCollider(a, { shape: { type: "sphere", radius: 1 }, sensor: true });
    const b = api.createBody({ index: 1, generation: 0 }, { type: "dynamic", position: [0.5, 0, 0], rotation: [0, 0, 0, 1] });
    api.addCollider(b, { shape: { type: "sphere", radius: 1 } });

    api.stepNearRealm(1 / 60);
    // Sensor should NOT produce contact manifolds
    const contacts = api.getContacts();
    expect(contacts.length).toBe(0);
    // Sensor SHOULD produce intersection pairs
    const intersections = api.getIntersections();
    expect(intersections.length).toBeGreaterThan(0);
    const pair = intersections[0];
    const entities = [pair.entityA, pair.entityB];
    expect(entities).toContainEqual({ index: 0, generation: 0 });
    expect(entities).toContainEqual({ index: 1, generation: 0 });
    api.destroy();
  });

  it("should accept heightfield colliders", async () => {
    const api = await makeAPI();
    const nrows = 3;
    const ncols = 3;
    const heights = new Float32Array([
      0, 0, 0,
      0, 1, 0,
      0, 0, 0,
    ]);
    const body = api.createBody({ index: 0, generation: 0 }, { type: "static", position: [0, 0, 0], rotation: [0, 0, 0, 1] });
    // Should not throw — heightfield is a typed shape variant now
    expect(() => {
      api.addCollider(body, {
        shape: { type: "heightfield", nrows, ncols, heights, scale: [10, 1, 10] },
      });
    }).not.toThrow();
    api.destroy();
  });
});
