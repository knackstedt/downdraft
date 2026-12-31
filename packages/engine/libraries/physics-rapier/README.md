# `@downdraft/engine/libraries/physics-rapier`

Rapier physics backend — WASM/native Rapier rigid-body simulation behind the engine physics API (PhysicsRapierLib descriptor). Both transports implement the same coordinated realm snapshot format used for save/load and rollback.

## Install

```sh
bun add @downdraft/engine/libraries/physics-rapier
```

## Key exports

- `PhysicsAPITok`
- `PhysicsRapierLib`
- `RapierPhysicsBackend`
- `UniversalPhysicsAPI`
- `bulkReadMultiRealm`
- `bulkReadTransforms`
- `bulkWriteTransforms`

See the [Downdraft engine repository](https://github.com/knackstedt/downdraft) for architecture docs and examples.
