---
title: SAB Communication
description: SharedArrayBuffer channels and zero-copy communication
---

DownDraft uses typed SharedArrayBuffer (SAB) channels for zero-copy, high-frequency communication between the sim worker and renderer. Channels are declared with `defineChannel` (`core/src/sab/define.ts`), which computes the binary layout (`layout.ts`) and produces typed reader/writer pairs over three buffer modes: **slots** (`slot-buffer.ts` — fixed-stride entity/player slots), **records** (`record-buffer.ts`), and **grids** (`grid-buffer.ts` — layered heightfield-style data).

## The single-writer constraint

Every SAB channel follows a **single-writer-per-region** rule: each region (header, slots, records, grid layers, input, stats) has exactly one writing thread; the other side only reads. This is not just a correctness nicety — the SAB polyfill (`sab-polyfill.ts`, used where real SharedArrayBuffer is unavailable) syncs regions copy-based over postMessage (`BufferSyncHost`/buffer-sync), and two writers to one region would silently overwrite each other. Channel ownership as documented in `define.ts`:

| Channel / region | Writer | Reader |
|---|---|---|
| `SimChannel` (entities, players, header) | sim worker | main/renderer |
| `InputChannel` (keyboard/mouse/controller input) | main | sim worker |
| `WaterChannel` | sim worker | renderer |
| grid sim buffers (e.g. sand) | sim worker — grid/fields/stats; main — **only** the embedded input region | opposite side |

When adding a channel or region: document the writer, give the other side a `Reader` only, and declare the region in the `BufferSyncConfig`.

## Communication tiers

| Boundary | Mechanism | Use case |
|---|---|---|
| Sim → Render | SAB channels + Atomics | entity/player state, weather, water/terrain fields, audio positions (per-frame, zero-copy) |
| Render → Sim | SAB input channels + postMessage | input state (SAB), commands/events (postMessage) |
| App ↔ Host | direct function calls (HostAPI) | saves, screenshots, window state, dialogs, restart |
| Host ↔ service/task/UI/plugin workers | postMessage / MessageChannel | control, jobs, raster frames — these boundaries are message-based, not SAB-shared state |
| Cross-thread sync | Atomics on SAB headers | sequence counters, seqlock read coordination |

## Sequence counters

Each channel carries a sequence counter in its header, bumped with `Atomics` when the writer publishes (`beginWrite`/`endWrite`/`bumpSequence` on the writer side):

- **Change detection** — readers poll `hasChanged(lastSeen)` and skip the channel entirely when the counter is unchanged. If only entity slots changed, water and terrain reads cost nothing.
- **Lock-free** — no mutexes, no blocking, no allocation.
- **Seqlock reads** — where a reader copies live data, the counter doubles as a seqlock: an odd value means a write is in flight. `ChannelReader` exposes `isWriteInProgress()` and `readConsistent()` helpers; the reader rechecks the counter after copying to detect a torn read.

## The actual channels

The engine's concrete channels (verify against `core/src/sab/` when adding to this list):

| Channel | Mode | Data |
|---|---|---|
| `SimChannel` (`sim-channel.ts`) | slots | entity + player slots (8192 entities / 8 players max), tick, time-of-day, weather/wind, physics timing breakdown |
| `InputChannel` / `CoreInputChannel` (`input.ts`, `core-input-channel.ts`) | record | keyboard keys, mouse position/delta/buttons, wheel, controller buttons/axes — main→sim |
| `MultiInputChannel` (`multi-input-channel.ts`) | slots | per-player input for multi-player apps |
| `ControllerDevicesChannel` (`controller-devices.ts`) | record | connected gamepad inventory/capabilities |
| `AudioSABChannelDef` (`core/src/audio/sab.ts`) | record | spatial audio source positions + listener position/orientation |
| `WaterChannel` (`libraries/water`) | grid | 256×256 layered heightfield/dynamics |
| Terrain/deformation channels (`libraries/marching-cubes`, `libraries/surface-nets`) | grid | voxel/heightfield deformation data |

Each channel is independent, with its own magic, version, and sequence counter — readers consume exactly the channels they care about.

## Frame sync and change detection

For SAB-backed data, `Atomics.store`/`Atomics.load` on the header sequence counter is the cross-thread change signal: the render thread polls, and skips the channel when unchanged. This composes with ECS change detection — a system querying `Changed(Transform)` is one integer comparison (`lastChanged >= lastReadTick`), and the SAB sequence counter plays the same role across the thread boundary.

`Atomics.wait`/`Atomics.notify` blocking synchronization is a **non-goal** for the render path — the render thread never blocks on the sim; stale-tolerant next-frame reads are the design. Any future use of blocking wait would be confined to worker-to-worker protocols, not the frame loop.
