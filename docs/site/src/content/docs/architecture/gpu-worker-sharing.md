---
title: GPU in Workers
description: Shared-device worker attachment, resource borrowing, and ordered cross-thread pass submission
---

wgpu device/queue/texture/buffer handles are **process-global integers** in the native FFI layer — a handle created on one thread is valid on every thread. That fact makes a careful sharing model possible: worker threads render with the host's single device instead of owning isolated GL/Vulkan contexts (which is what made GPU-in-worker impossible under Electron-style multi-process designs). The model lives in `packages/platform-native/src/gpu/` (`shared-device.ts`, `share-broker.ts`, `borrow.ts`, `pass-channel.ts`).

```
┌─ owner (main thread) ──────────────────────────────────────────┐
│ device (the one process device)                                │
│  ├─ GpuShareBroker ── payload() ──postMessage──► worker        │
│  ├─ GpuPassMailbox ◄── postPass(cb.finish(), slot) ── worker   │
│  └─ submit ordering: preSubmit → viewports → preUi → composite │
└────────────────────────────────────────────────────────────────┘
         ▲ attachSharedDevice(handle, cells) — non-owning view
```

## Ownership rules

These rules are the entire safety model — every API exists to enforce them:

1. **Only the owner destroys the device.** A worker's shared-device view is non-owning; `destroy()` on it is a no-op by construction.
2. **Workers detach before the owner destroys.** `retireSharedDevice` performs a detach handshake: it raises the dead/detach flags in the shared cells and waits (bounded) for workers to acknowledge *before* the owner runs `device.destroy()`. `NativeHostContext.destroy()` additionally marks all cells dead as a synchronous kill switch.
3. **Detach is local unwiring first, attach-count decrement second.** A worker that decremented first could leave the owner believing the worker was done while it still touched handles.
4. **A worker never calls `installGPU()`/`requestDevice()`.** There is exactly one device, owned by the host.

## The attach protocol

- **Owner side** — `GpuShareBroker` owns the **single** `DeviceStateCells` set for a device and `payload()` produces the transfer payload posted to each worker. Never call `shareDevice` per consumer: a second call clobbers `device.sharedState` and orphans the first consumer's liveness tracking.
- **Cells** — `DeviceStateCells` is a small SharedArrayBuffer with generation / attached / alive slots. Generation distinguishes a reborn device from a stale handle; the alive bit is the synchronous kill switch.
- **Worker side** — `attachSharedDevice(handle, cells)` builds the non-owning view. `createGpuWorkerContext` implements the conventional `gpuAttach`/`gpuReady`/`gpuDetach`/`gpuDetached` message prelude so worker authors don't hand-roll the handshake.

## Borrowing and cloning resources across threads

`borrow.ts` implements the resource-handoff conventions:

- Prefer an **owning texture alias** for cross-thread texture use. `GpuShareBroker.cloneTextureForWorker` uses `wgpu_shim_clone_texture` to clone the owner's handle; wgpu textures are Arc-backed, so the alias shares the same GPU storage without copying pixels, while its boxed FFI handle is independently owned. The owner may release its handle immediately — texture resizing cannot dangling-reference a worker FFI call. The caller posts the alias pointer, then `transfer()`s ownership after the post succeeds (or `destroy()`s an undelivered alias).
- A worker can **borrow** owner-created textures/buffers (`borrowGpuTexture`/`borrowGpuBuffer`) — the wrapper forwards usage but its `destroy()` is disarmed. This remains appropriate only with an explicit deferred-destroy protocol; it is not safe to infer safety from a timeout because a busy worker may not have entered the FFI call yet.
- The owner can **import** worker-exported resources with `importGpuTexture`/`importGpuBuffer`, producing owning wrappers of worker-created resources. `markTransferred` disarms the release hook on the exporting object so only one side frees.
- **Deferred destroy** — because worker and owner encode/submit asynchronously, a borrowed resource must not be freed while the other side may still reference it in a pending submission. html-ui's `texBind`/`texAck` still demonstrates the acknowledgement shape, but panel textures now use owning aliases; there the ack is bind bookkeeping rather than a lifetime guard.

## Ordered pass submission — `GpuPassMailbox`

A worker that renders offscreen passes needs its commands ordered into the owner's frame. wgpu queues don't accept cross-thread submissions in a defined order, so the mailbox makes ordering explicit:

```
worker:  encoder.finish() → postPass(cb, "preSubmit" | "preUi")
owner:   mailbox.watch(worker)  →  drain("preSubmit") / drain("preUi")
```

- `postPass` exports the finished command buffer's raw refs to the owner (`exportCommandBuffer` / `importCommandBuffer` / `submitCommandPtrs` underneath).
- The mailbox is **stale-tolerant and next-frame**: passes arriving late land in the next frame's batch; nothing rendezvous-blocks the worker or the render loop.
- `AppRenderer` drains `"preSubmit"` into the frame's submit batch (before viewports) and `"preUi"` ahead of the UI-composite submit, so worker passes compose correctly under on-screen UI.
- `onPush` re-arms damage-gated loops: a pushed pass is damage, so a dirty-skip app doesn't sleep through worker output.
- Invalid refs are imported, skipped, and released by submit rather than crashing the frame — a half-dead worker can drop frames but can't corrupt the owner's queue.

## What this enables today

- **html-ui direct upload** — the UI worker `queue.writeTexture`s panel dirty-rectangles straight into panel textures through its shared view instead of posting pixel buffers for the main thread to upload.
- **Offscreen compute/render workers** — terrain, water, splat, and procedural passes encoded in workers land in the ordered frame batch.
- **Profiling** — worker-side timestamps and copies use the same device timeline.

## Device loss

Worker views go invalid with the device: the cells' dead bit is the synchronous signal, and generation mismatch prevents reattaching a stale handle after a rebirth. Actual in-place worker reattach after device loss is future work — today the recovery path is session/process restart. See [GPU Worker Reattach](/architecture/gpu-worker-reattach/).
