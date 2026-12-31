---
title: Physics
description: Physics abstraction layer and Rapier backend
---

DownDraft physics is a backend-agnostic API (`core/src/physics`) with a Rapier implementation (`libraries/physics-rapier`). On the native runtime the backend is a Rust cdylib driving Rapier over FFI (batched calls, no per-step marshalling overhead); elsewhere it falls back to the Rapier WASM build. Use this guide when adding collision, rigid bodies, character movement, or raycast queries to an app.

## When to use which layer

- **Most apps:** declare `PhysicsRapierLib` in the AppModule and inject the typed token — the host builds and configures everything.
- **Full control:** construct `RapierPhysicsBackend` + `UniversalPhysicsAPI` yourself (the escape hatch — same objects, manual wiring).
- **Custom backend:** implement the `PhysicsBackend` interface (`core/src/physics/interface.ts`) and register it — the entire app-facing API is backend-agnostic.

## Declarative setup (recommended)

```typescript
import { startApp } from "@downdraft/engine/app/main";
import { PhysicsRapierLib, PhysicsAPITok } from "@downdraft/engine/libraries/physics-rapier";

startApp({
  libraries: [
    // plain entry, or [PhysicsRapierLib, { maxEntities: 8192 }] to override config
    PhysicsRapierLib,
  ],
  // ...
});
```

The library creates the backend and a `UniversalPhysicsAPI` on the sim side and provides it under the `PhysicsAPITok` token — sim code injects it through the typed-DI graph (see [Module System](/architecture/module-system/) for how `libraries: [...]` auto-wiring and `inject` work). Meaningful config overrides (`PhysicsRapierLibConfig`): `gravity` (default `[0, -9.8, 0]`), `fixedDt` (default `1/60`), `maxEntities` (4096), `workerCount` (0 = single-threaded), `stepBudgetMs` (16), plus per-tier `realmConfigs` and a `devMode` flag that turns on input assertions.

## Bodies and colliders

All physics objects are manipulated through opaque `PhysicsBody` handles — raw backend handles never leak into app code. Bodies are created against an ECS entity:

```typescript
const body = physics.createBody(entity, {
  type: "dynamic",                    // "static" | "dynamic" | "kinematic"
  position: [0, 5, 0],
  rotation: [0, 0, 0, 1],             // quaternion
  linearDamping: 0.05,
  ccdEnabled: true,                   // fast-moving bodies
  mass: 1.0,
});

physics.addCollider(body, {
  shape: { type: "box", halfExtents: [0.5, 0.5, 0.5] },
  friction: 0.8,
  restitution: 0.1,
  density: 1.0,
  // sensor: true,                   // overlap events, no contact response
  // collisionGroups: 0x...,         // membership/filter bitfields
});
```

Collider shapes: `box` (half extents), `sphere` (radius), `capsule` (halfHeight + radius), `convex` (point cloud), `mesh` (triangle soup — static geometry only in practice), and `heightfield` (terrain). Prefer the cheapest shape that fits: convex/mesh colliders cost orders of magnitude more than primitives.

The body manipulation API is direct and validated (NaN/Inf inputs throw in `devMode`): `setPosition`/`getPosition`, `setRotation`/`getRotation`, `setLinearVelocity`/`getLinearVelocity`, `setAngularVelocity`, `applyForce`, `applyImpulse`, `applyImpulseAtPoint`, `applyTorque`, `applyTorqueImpulse`, `wakeUp`/`isSleeping`, plus `setBodyType` for dynamic↔kinematic switches. `*Raw` variants of the transform accessors write into preallocated arrays for hot loops that can't afford allocation.

## Stepping the simulation

Physics uses a fixed timestep inside an accumulator — rendering/tick rate decouples from simulation rate. Two driving patterns exist:

- **Apps with their own fixed-step driver** call `physics.stepNearRealm(dt)` directly. This steps only the near realm and bypasses LOD/realm-membership updates.
- **Full ECS integration**: `createPhysicsSystem(resources)` (`core/src/physics/physics-system.ts`) builds a `Stage.Physics` system that runs the whole pipeline per step — kinematic sync-in, accumulator-driven fixed steps, realm membership updates, interpolation buffer writes, load shedding, CCD heuristics, NaN safety sweeps, dynamic-body sync-out, and snapshot ticking. This is the path the tiered realm machinery is designed around.

Either way, dynamic-body transforms flow back into the ECS each tick; use `getInterpolatedTransforms(alpha, outBuffer, entityCount)` for render-side interpolation between fixed steps.

## ECS components

Core registers physics-flavored components for apps that want entity-level data (`core/src/physics/body.ts`, `collider.ts`):

- `RigidBody` — body type and physical parameters
- `Velocity` — linear and angular velocity
- `PhysicsTransform` — the transform synced between physics and ECS
- `Collider` — shape data; factory helpers `createBoxCollider(halfExtents)`, `createSphereCollider(radius)`, `createCapsuleCollider(halfHeight, radius)`, `createMeshCollider(vertices, indices)`, `createConvexCollider(vertices)`

These are data only — they become live physics objects when a system (yours or `createPhysicsSystem`) reconciles them with the backend.

## Character controller

The built-in character controller is kinematic collision-and-slide — you supply a desired movement vector per tick, it resolves collisions, slopes, and steps:

```typescript
const handle = physics.createCharacterController({
  offset: [0, 0.1, 0],          // capsule offset from entity origin
  radius: 0.35,
  halfHeight: 0.8,
  slide: true,
  autostep: { enabled: true, minWidth: 0.2, maxHeight: 0.4 },
  maxSlope: Math.PI / 4,        // steeper = wall, not walkable
  minSlopeSlide: Math.PI / 3,
  snapToGround: 0.4,
  applyImpulsesToDynamicBodies: false,
}, entity);

// per tick:
const result = physics.characterMove(handle, [dx, dy, dz], dt);
```

`characterMove` returns a `CharacterMoveResult` (grounded state, actual movement, collisions). The controller handles slope limits, autostepping over low geometry, and snapping to ground on downward slopes — the standard set of first/third-person movement behaviors. There is also a lower-level `CharacterControllerSystem` (`core/src/physics/character.ts`) plus the `CharacterController` ECS component for apps driving characters through the ECS. A raycast-vehicle API (`createVehicle`, `vehicleAddWheel`, `vehicleSetWheelInput`, `vehicleUpdate`) is available on backends that support it.

## Queries: raycasts, contacts, sensors

```typescript
const hit = physics.raycast(origin, direction, maxDistance, {
  collisionGroups: 0xffffffff,
  excludeEntity: playerEntity,
});
// hit: RaycastResult | null — entity, point, normal, distance
```

`raycastMulti` returns all hits along the ray. Contacts arrive through `getContacts()` (manifolds with normals, contact points, penetration depth) and sensor overlaps through `getIntersections()` — both read after stepping. If your app doesn't use contacts, the `extractContacts: false` `PhysicsModuleConfig` flag skips extracting them entirely (a measurable step-time win) and `readBackTransformsOnStep` is the analogous switch for transform readback — both are manual-wiring knobs on `UniversalPhysicsAPI`'s config, not currently forwarded through `PhysicsRapierLibConfig`.

## Realms: tiered simulation

Physics scales through **multiple concurrent realms** — near/mid/far tiers (`RealmTier.Near/Mid/Far`) with per-tier tick frequency, solver iteration counts, and transfer thresholds. Bodies migrate between tiers based on distance to player cameras: nearby bodies simulate at full fidelity every tick, distant bodies tick at half or quarter rate with fewer solver iterations. A `RealmManager` handles membership and transfer; `setImportance(body, weight)` lets apps pin important bodies to higher fidelity.

Beyond LOD, separate realms are useful for isolated simulation spaces (interior vs exterior), local physics bubbles, or editor preview physics that must not touch the live world.

`physics.snapshot()` returns one versioned binary snapshot covering all three tiers coherently: body/collider state (including transforms, velocities, sleep state, and mesh/heightfield shape data), character controllers, joints, vehicles, duplicated static-body copies, tier membership, and `RealmManager` bookkeeping. `physics.restore(data)` reverts physics to that coordinated state, removing physics bodies created after the snapshot and restoring bodies destroyed after it. This is the physics portion of save/load and network rollback (`predictionMode` config).

Snapshots are canonical engine state rather than Rapier's opaque serde state: they work across the native FFI and WASM backends, but they reconstruct the world instead of preserving solver-internal warm-start/contact-manifold state. Vehicle controllers and wheel setup are restored, while transient wheel inputs and suspension internals are not. Snapshots also do not serialize ECS entities, gameplay state, interpolation buffers, or input history — coordinate physics restore with the app's save/rollback pipeline so entity lifetimes stay consistent.

## Load shedding and safety

The API layers several protections you get for free through `UniversalPhysicsAPI`:

- **Safety layer** — input validation (dev mode) and periodic NaN sweeps that sanitize solver output before corrupt values spread.
- **CCD heuristic** — enables continuous collision detection selectively on bodies whose speed relative to their size risks tunneling, instead of paying for CCD everywhere.
- **Load shedder** — when the step budget is blown, aggressive sleeping kicks in first, then hard freezing, so a physics spiral degrades gracefully instead of hanging the sim thread.

## Further reading

- [Module System](/architecture/module-system/) — library auto-wiring, typed DI tokens
- [Engine Internals](/architecture/engine-internals/) — fixed-step loop, SAB transform sync
- [ECS](/guides/ecs/) — stages, systems, and where `Stage.Physics` sits in the tick
