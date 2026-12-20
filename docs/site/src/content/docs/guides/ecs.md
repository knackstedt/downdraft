---
title: ECS
description: Entity Component System architecture and usage
---

DownDraft's simulation state lives in an archetype-based Entity Component System (`packages/engine/core/src/ecs`). Use it for any game state that systems update per tick — positions, health, inventory, AI state. It is not a scene graph or a UI tree; rendering and UI consume ECS state, they don't live in it.

## Core concepts

### Entity

An entity is a lightweight handle: `{ index: u32, generation: u32 }` — 8 bytes. When an entity is despawned its index is recycled with a bumped generation, so stale handles fail validation instead of silently corrupting a different entity (`isAlive(entity)`).

### Component

Components are plain data objects registered with defaults:

```typescript
import { component } from "@downdraft/engine";

const Health = component("Health", { hp: 100, max: 100 });
// `Component.register(name, defaults)` is an alias for the same function.
```

`Health` is a `ComponentDefinition`: `{ id, name, defaults, create(overrides) }`. `create()` returns a fresh data object with the `__componentId` tag. For hot numeric data there is also `soaComponent(name, { x: "f32", ... })`, which stores fields in typed-array columns instead of objects — use it for components iterated in tight loops every tick.

### Archetype

All entities with the same component set share an archetype — a table with column storage per component type. Iterating "all entities with Transform + Velocity" walks contiguous columns, which is what makes queries fast. Adding or removing a component *moves* the entity to a different archetype, so prefer stable component sets over churn-heavy add/remove cycles in hot paths.

### Query

Queries declare the component types a system reads and iterate matching entities:

```typescript
import { queryFromDefs, queryChanged, queryExcluded } from "@downdraft/engine";

const moving = queryFromDefs(Position, Velocity);
// inside a system:
moving.iterate(ctx.tick, (entity, [pos, vel], row) => {
  // object components come back as the stored object;
  // SoA components come back as the column's typed-array map (indexed by `row`)
});
```

Variants: `query(requiredIds)` for raw ids, `queryExcluded(required, excluded)` for `Without` filters, `queryChanged(required, changedComponent)` to iterate only entities whose component was written since the query last ran (see change detection below).

### System

Systems are named functions registered into a stage:

```typescript
import { Stage, system } from "@downdraft/engine";

const gravitySystem = system("gravity", Stage.Update, (ctx) => {
  moving.iterate(ctx.tick, (entity, [pos, vel]) => {
    vel.y -= 9.81 * ctx.dt;
  });
}, { queries: [moving], after: ["input"] });

world.schedule.addSystem(gravitySystem);
```

Stages run in fixed order per step: `Input → Update → Physics → PostUpdate → Render`. Within a stage, `after`/`before` constraints order systems topologically; registration order breaks ties. The schedule is **single-threaded** — there is no parallel system scheduler. CPU-heavy work is offloaded to dedicated workers (the task pool, library-owned workers, plugin workers) instead of parallelizing the ECS itself.

`systemWithParams` is a typed convenience wrapper that injects queries and resources as function arguments:

```typescript
import { q, res, resourceToken, systemWithParams } from "@downdraft/engine";

const GravityTok = resourceToken<number>("gravity");
world.setResourceTyped(GravityTok, 9.81);

world.schedule.addSystem(systemWithParams(
  "gravity",
  Stage.Update,
  [res(GravityTok), q(Position, Velocity)],
  (ctx, gravity, entities) => {
    entities.iterate(ctx.tick, (entity, [pos, vel]) => {
      vel.y -= gravity.value! * ctx.dt;
    });
  },
));
```

`res()` handles are live views — read `.value` inside the system body, not at setup time.

### Resources

World-scoped singletons live in typed resource tokens, not in components:

```typescript
world.setResourceTyped(GravityTok, 9.81);
world.getResourceTyped(GravityTok); // number | undefined
```

### Events

Events are double-buffered channels on `world.events`. `world.step()` calls `events.swapAll()` at the start of every tick, so events written this tick become readable next tick — this eliminates mutation-during-iteration bugs by construction:

```typescript
world.events.send("damage", { entity, amount: 25 });   // any system, any stage
// next tick:
for (const ev of world.events.read<{ entity: Entity; amount: number }>("damage")) { /* ... */ }
```

Channels are created lazily by name. A full queue (10 000 events) drops the oldest events and logs a warning rather than growing unboundedly.

### Commands (deferred structural changes)

`world.despawn`, `world.addComponent`, and `world.removeComponent` do **not** mutate archetypes immediately — they queue commands that are flushed at the end of `world.step()`. Systems can therefore despawn entities mid-iteration without corrupting the columns being iterated. If you need a structural change visible outside the step loop (e.g. in setup code), call `world.flushCommands()` explicitly or use the immediate `world.spawn()` — spawn is immediate, only structural *mutation* of existing entities is deferred.

## Minimal example

```typescript
import { component, queryFromDefs, Stage, system, World } from "@downdraft/engine";
import { c, spawn } from "@downdraft/engine/scene";

const Position = component("Position", { x: 0, y: 0 });
const Velocity = component("Velocity", { x: 0, y: 0 });

const world = new World();

// spawn(world, ...specs) builds the component map for you:
const entity = spawn(world, c(Position, { x: 3 }), c(Velocity, { x: 1 }));

const movement = queryFromDefs(Position, Velocity);
world.schedule.addSystem(system("movement", Stage.Update, (ctx) => {
  movement.iterate(ctx.tick, (e, [pos, vel]) => {
    pos.x += vel.x * ctx.dt;
    pos.y += vel.y * ctx.dt;
  });
}, { queries: [movement] }));

world.step(1 / 60); // advance one tick — typically called from the sim worker's tick loop

world.getComponentDef(entity, Position)?.x; // read back via the typed def API
```

The low-level equivalent of the def-typed API exists too (`world.spawn(new Map())`, `world.addComponent(entity, Position.id, Position.create())`) — prefer the `*Def` variants (`addComponentDef`, `getComponentDef`, `hasComponentDef`), which carry types.

In a real app you rarely drive `world.step` yourself: the sim worker (`createSimWorker`) owns the fixed-step loop, and the world usually lives inside it. See [Process Model](/architecture/process-model/) for how sim and renderer threads are split.

## Hierarchy

`Hierarchy` (`@downdraft/engine`) is a standalone structure class that parents entities into a tree:

- Every entity hangs under the implicit `ROOT_ENTITY` — there are no orphans.
- Parent/child links are stored in a side table, **not** in archetype columns, so reparenting never triggers an archetype move.
- `setParent(entity, newParent)` rewires the link, updates both parents' child lists, and marks the entity and its descendants dirty — iteratively, so deep hierarchies can't overflow the stack.
- The `dirty` flag is derived-data invalidation: a transform-propagation system sets it when a parent moves and clears it after recomputing world transforms. It is distinct from the per-component `lastChanged` tick counter.

The hierarchy deliberately stores structure only — world-transform composition (`worldTransform = parent.worldTransform * localTransform`) is computed by whichever transform system the app runs, lazily, using the dirty flags. `AppWorld` (`core/src/scene/world.ts`) bundles a `Hierarchy` with the prefab factory for apps that want the conventional wiring.

## Change detection

Change detection is opt-in, not automatic: components carry an optional `lastChanged` tick field, stamped only when writes go through `ChangeTracker` (`core/src/change-detection`):

```typescript
import { ChangeTracker } from "@downdraft/engine";

const tracker = new ChangeTracker(world);
tracker.write(entity, Health.id, (h) => { h.hp -= 25; }); // mutates + stamps lastChanged = current tick
```

`queryChanged(required, changedComponent)` then iterates only entities whose `lastChanged` is newer than the query's own last run — a single integer comparison per entity. Use it for derived-data pipelines (rebuild mesh when voxels change, re-sync physics when a transform changes) rather than re-processing whole columns every tick — but remember the contract: **writes that bypass the tracker are invisible to change-filtered queries.** Direct field mutation is fine for data nothing observes through `queryChanged`.

## When *not* to use the ECS

- Renderer frame state (camera uniforms, GPU handles) — belongs in render passes, not the sim world.
- One-shot events — use the event channels, not marker components.
- UI state — use the app's store (zustand) or your UI layer's own state; the ECS is sim-side only.

## Further reading

- [Process Model](/architecture/process-model/) — where the world lives and how SABs sync it to the renderer
- [Engine Internals](/architecture/engine-internals/) — sim worker, fixed-step loop, deterministic RNG
- [Module System](/architecture/module-system/) — how libraries provide/inject typed resources around the world
