---
title: Troubleshooting
description: Common issues and solutions
---

## GPU & rendering

### WebGPU not available / renderer fails to initialize

**Symptom:** Renderer fails to initialize or shows a blank canvas.

**Solutions:**

1. Check whether the GPU adapter policy already degraded you to software —
   the boot log prints the resolution trail. The default `auto` policy
   falls back to the software adapter (llvmpipe/lavapipe) automatically, so
   a total failure usually means the *software* path also failed or the app
   pinned `hardware`/`performance` mode.
2. Force the software adapter to rule out driver breakage:

   ```bash
   DOWNDRAFT_GPU=swiftshader draft dev
   ```

   If the app boots under swiftshader but not hardware, the driver stack is
   the problem — update drivers, or deny the broken driver via
   `DOWNDRAFT_GPU_DENY` / `"gpu": { "deny": [...] }`.
3. Update your GPU drivers. On Linux, ensure proper Vulkan drivers are
   installed:

   ```bash
   # Debian/Ubuntu
   sudo apt install mesa-vulkan-drivers vulkan-tools
   # Fedora
   sudo dnf install mesa-vulkan-drivers vulkan-tools
   # Arch
   sudo pacman -S vulkan-driver vulkan-tools
   ```

   Verify with `vulkaninfo`.
4. Repeated hardware-boot crashes latch the app onto the software adapter
   (`<userData>/gpu/gpu-state.json`). The latch self-heals after a driver
   change, but you can force a hardware retry immediately by deleting that
   file or setting `DOWNDRAFT_GPU=hardware`.
5. Virtualized GPUs (virtio-gpu/`venus`, Android emulator `gfxstream`) are
   on the built-in denylist because they `abort()` inside `requestDevice` —
   on VMs expect the software adapter unless the host GPU is passed through.

### Blank screen / white screen

**Symptom:** The native window opens but shows a blank or black screen.

1. Check the terminal output and the devtools overlay console for errors.
2. Confirm WebGPU is working (see above) — try `DOWNDRAFT_GPU=swiftshader`.
3. Run `draft dev` from inside the app directory — the app is inferred from
   the cwd, and the wrong directory boots nothing.
4. Beware the swapchain footgun: `getCurrentTexture()` is not idempotent on
   the native host. Custom render code should join in-flight frames via
   `getFrameSurfaceTexture()`/`peekCurrentTexture()` rather than acquiring
   (see [Known Limitations](/reference/limitations/)).

### Frame rate issues on multi-monitor Linux (X11)

**Symptom:** App runs too fast on multi-monitor X11 setups.

This is a known X11 issue where the render loop is driven at the fastest
monitor's refresh rate. Use the frame rate limiter:

```typescript
renderer.setFrameRateLimit(60); // or your monitor's refresh rate
```

## Runtime & packaging

### Deno runtime issues

**Symptom:** `draft release` fails with `no libdowndraft_platform build
found for linux-x64` after `deno install`, or `deno run
src/native-entry.ts` fails with type-stripping errors.

**Solutions:**

1. `deno install` does not run npm lifecycle scripts, so
   `@downdraft/platform-native`'s postinstall (`native/fetch-native.mjs`)
   never downloads the engine cdylibs. Either also run `bun install`/`npm
   install` in the app directory (a normal `node_modules` layout is what
   the packager expects), or fetch them manually:

   ```bash
   node node_modules/@downdraft/platform-native/native/fetch-native.mjs
   ```

2. Direct `deno run` of the app entry is not supported — Deno refuses to
   strip TypeScript types from files under `node_modules` (upstream
   limitation; the published `@downdraft/*` packages ship TypeScript
   sources). Use the dev shell, which transforms the sources through Vite's
   ModuleRunner before Deno sees them:

   ```bash
   draft dev --runtime=deno
   ```

   No `deno.json` is required for this path. To make the choice persistent,
   set `"runtime": "deno"` in `downdraft.config.json`.

3. `deno install` enforces a minimum dependency age by default — freshly
   published `@downdraft/*` versions are rejected for ~24h. Pass
   `--minimum-dependency-age=0` (or wait) when consuming a just-published
   release.

### Build fails

**Symptom:** `draft release --stage=build` fails.

**Solutions:**

1. Ensure all dependencies are installed: `bun install`
2. Clear the build cache: `rm -rf dist out`
3. Build with verbose logging for the real error:

   ```bash
   draft release --stage=build --mode=prod --out=dist --verbose
   ```

### High CPU usage in dev mode

**Symptom:** CPU usage is high even when the app is idle.

Expected in dev mode — telemetry, hot reload, and devtools overhead. Use a
production build for performance testing:

```bash
draft release --stage=build --mode=prod --out=dist
```

## Simulation & audio

### Sim worker crash

**Symptom:** Error banner appears, simulation freezes.

The sim worker supervisor automatically restarts once from a checkpoint. If
a second crash occurs in a short window, the render loop halts with a fatal
error.

1. Check the console output for the crash reason.
2. Run with verbose logging for more detail:

   ```bash
   cd <app-directory> && draft dev --verbose
   ```

3. If the crash is reproducible, use MCP `checkpoint` tools to save state
   before the crash point.

### Native audio module not loading

**Symptom:** Audio doesn't play, console shows FFI errors.

1. The Kira backend (`KiraAudioBackend` / `AudioKiraLib` in
   `libraries/audio-kira`) loads the `libdowndraft_audio` cdylib over FFI;
   set `AUDIO_NATIVE_PATH` to point at a specific build.
2. Build the cdylib with `cargo build -p downdraft-audio` (crate under
   `packages/engine/libraries/audio-kira/native`).
