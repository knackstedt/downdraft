# `@downdraft/engine/libraries/physics-native`

Pure-TypeScript physics backend implementing the engine `PhysicsBackend` interface — despite the package name, it has no native dependency. Supports coordinated realm snapshots through the common physics snapshot contract.

## Install

```sh
bun add @downdraft/engine/libraries/physics-native
```

## Key exports

- `Broadphase`
- `NativePhysicsBackend`
- `PhysicsNativeAPITok`
- `PhysicsNativeLib`
- `detectCollision`
- `integrate`
- `resolveContact`

See the [Downdraft engine repository](https://github.com/knackstedt/downdraft) for architecture docs and examples.
