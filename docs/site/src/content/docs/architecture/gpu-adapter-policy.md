---
title: GPU Adapter Policy
description: Hardware/software adapter selection, crash latch, GL fallback, and sticky ICD narrowing
---

App boot never calls raw `gpu.requestAdapter()`. Adapter and device acquisition go through `packages/platform-native/src/gpu/adapter-policy.ts` (planning) and `adapter-boot.ts` (execution). The policy exists because real driver stacks fail in hostile ways: some adapters `abort()` the process inside `requestDevice`, some probe paths cost hundreds of megabytes of memory, and a machine that crashes at boot must not crash-loop forever.

## Configuration precedence

```
highest   env vars ── DOWNDRAFT_GPU, DOWNDRAFT_GPU_MODE,
           DOWNDRAFT_GPU_BACKEND, DOWNDRAFT_GPU_FALLBACK, DOWNDRAFT_GPU_DENY
middle    downdraft.config.json "gpu" block
lowest    persisted crash latch (<userData>/gpu/gpu-state.json)
```

Env overrides config; both override the persisted latch.

### The `mode` preset

The coarse app-facing knob is `"gpu": { "mode": ... }`:

- **`"performance"`** (games) — hardware-only; boot fails rather than silently degrading to software rendering.
- **`"stability"`** (desktop apps) — the graceful chain: vulkan → gl/virgl → software.

Granular fields (`adapter`, `softwareFallback`, `glFallback`, `deny`, `backend`, …) override the individual pieces of whichever preset they sit beside. Defaults with no config are `adapter: "auto"` + `softwareFallback: true` — apps get reliable software rendering for free.

## Boot chain

`planGpuBoot` produces the ordered plan; `adapter-boot.ts` executes it:

1. **Latch probe** — if a previous crash latched `software`, decide whether hardware may be retried (see below). The probe is `requestAdapter` + info query **only** — `requestDevice` is where hostile drivers abort, so the probe never reaches it.
2. **Hardware attempt** — request the adapter on the primary instance, query info, check the denylist, then request the device. The built-in denylist (`venus`, `gfxstream`) rejects adapters known to abort inside `requestDevice` — after the info query but before device creation.
3. **GL fallback tier** (`glFallback`) — a *second* `WgpuGPU("gl")` instance running the GLES backend. Because wgpu surfaces are instance-scoped, `adoptGpuInstance` repoints the globals (`navigator.gpu`, `__wgpuInstancePtr`) and `window.recreateGpuSurface` rebinds the surface to the winning instance. GL on Wayland presents but is experimental: the event loop's display handle is bound for EGL, surface usages clamp to caps, `viewFormats` are dropped (gamma shift), `captureScreenshot` is unavailable (no `COPY_SRC`), and feature coverage is narrower than Vulkan.
4. **Software adapter** — a dedicated software-ICD instance (`new WgpuGPU(undefined, { software: true })`) with `forceFallbackAdapter`. The primary instance deliberately filters llvmpipe out, so software rendering never "wins" the hardware tier by accident.

## Crash sentinel and latch

Driver crashes inside device creation kill the process before any JS error handling can run, so detection is externalized:

- Before the hardware attempt, the boot writes a `<userData>/gpu/hardware-boot.pending` sentinel containing a per-process nonce.
- The sentinel is disarmed on the first presented frame (`markHealthy`) or on clean exit.
- A stale sentinel at next boot means the hardware boot path killed the process → crash count incremented.
- `CRASH_LATCH_THRESHOLD` (2) consecutive deaths latch `latchedAdapter: "software"` in `<userData>/gpu/gpu-state.json`. Subsequent boots go straight to software — the machine renders slowly instead of not at all.

### Self-healing

The latch is not permanent:

- The driver-stack identity (`lastHardwareAdapterInfo`) is persisted before every `requestDevice` and snapshotted at latch time (`latchedAdapterInfo`).
- A latched `auto` boot runs the safe probe; hardware is retried when the probed identity **differs** (driver updated/reinstalled) or the probation window elapsed.
- Probation starts at `LATCH_RETRY_BASE_MS` (24h) and doubles per failed retry up to `LATCH_RETRY_MAX_MS` (7d).
- The probe itself is guarded by a `probe-boot.pending` sentinel: a driver corrupted enough to die inside `requestAdapter` sets `probeDead`, after which latched boots skip probing entirely and retry blind only on the probation schedule — never a crash-every-boot loop.
- `markHealthy` on a successful hardware boot resets the crash streak and clears the latch. An explicit hardware choice (env/config) also bypasses the latch.

## Sticky-vendor ICD narrowing

On multi-GPU Linux hosts, enumerating Vulkan ICDs probes every present vendor's driver — each probe dlopens and initializes it (radv maps ~40–45 MB of libLLVM even when it always loses to the discrete GPU). `gpu/icd-sticky.ts` plus the Rust `wgpu_shim_set_icd_allowlist` implement the optimization:

- When `gpu-state.json`'s `lastHardwareAdapterInfo` records a Vulkan winner, `installGPU`/`early-host` call `applyStickyIcdFilter` before creating the primary instance, so `vkCreateInstance` sees only that vendor's ICDs.
- **Recovery layer 1** — the Rust filter ignores an allowlist that would empty the detected set (e.g. the pinned hardware was removed), falling back to full enumeration.
- **Recovery layer 2** — if a narrowed instance returns no adapter, `adapter-boot` retries widened: `icdFilterNarrowed` → `clearIcdAllowlist` → fresh `WgpuGPU` + `adoptGpuInstance`.
- Narrowing is skipped entirely for explicit-ICD envs (`DOWNDRAFT_VULKAN_ICD`, `VK_DRIVER_FILES`), `adapter: "software"`, a software crash latch, non-Vulkan backends, and a missing appId.

The allowlist is a **process global consumed at `vkCreateInstance`** — install/clear it around instance creation only; never assume it scopes to one call site.

## Memory and cost notes

- Each redundant ICD probe is real memory (tens of MB of driver LLVM); the sticky filter is why multi-GPU machines don't pay it per boot.
- The software instance is only created when the chain reaches it — hardware-healthy machines never map llvmpipe.
- The probe path intentionally stops at info query; the cost of a probe is bounded even on hostile stacks.

## Future work

- Per-application adapter affinity (preferring the dGPU the compositor is on) is not yet policy-driven.
- GL-tier feature negotiation is manual; capability-probed fallbacks within the GL tier are future work.
