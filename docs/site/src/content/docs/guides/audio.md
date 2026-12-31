---
title: Audio
description: Audio system with the Kira backend
---

DownDraft's audio is a backend-agnostic API (`core/src/audio`) with a Kira implementation (`libraries/audio-kira`) — a Rust cdylib (`libdowndraft_audio`, crate `downdraft-audio` under `libraries/audio-kira/native`) loaded over FFI, mixing through the Kira audio engine on a native audio thread. Audio is sim-side only: sounds are triggered, positioned, and mixed from the simulation thread; there is no renderer component.

## Declarative setup (recommended)

```typescript
import { startApp } from "@downdraft/engine/app/main";
import { AudioKiraLib, AudioEngineTok } from "@downdraft/engine/libraries/audio-kira";

startApp({
  libraries: [AudioKiraLib],
  // or: libraries: [[AudioKiraLib, { maxSources: 512 }]],
  // ...
});
```

The library constructs a `KiraAudioBackend` on the sim side and provides it under the `AudioEngineTok` typed token — sim code injects it through the DI graph (see [Module System](/architecture/module-system/)). Config (`AudioKiraLibConfig`): `sampleRate` (44100), `bufferSize` (1024), `channels` (2), `spatialEnabled` (true), `maxSources` (256), `speedOfSound` (343).

If the native library is unavailable (or fails its ABI check), the backend degrades to a silent JS mode with a log line instead of crashing — audio code keeps working, you just hear nothing. Check for the `audio-kira` log tag when sound is missing entirely.

## Loading and playing sounds

Supported container formats: **WAV, OGG, MP3, FLAC** — the native side decodes them, so you hand the backend the encoded file bytes. The canonical loading helpers live in `core/src/assets/loader-audio.ts`:

```typescript
import { AudioEngine, loadAudioFile } from "@downdraft/engine";

// loadAudioFile/loadAudioFromBuffer take an AudioEngine wrapper — construct
// one around the injected backend (cheap; it forwards straight through):
const engine = new AudioEngine(backend);
await loadAudioFile("assets/explosion.ogg", engine);
// registers the buffer under id "assets/explosion.ogg"
```

`registerAudioLoader(assetManager, engine)` wires all four extensions into the asset manager; `loadAudioFromBuffer(format, arrayBuffer, engine)` covers bytes you already have in memory (embedded or downloaded assets). If you build the `AudioBufferDesc` yourself you can also call `backend.loadBuffer(desc)` directly — same outcome, no wrapper needed.

Buffers are keyed by the id they were loaded with — asset helpers use the asset path, while a manual `AudioBufferDesc` uses its `desc.id`. Playing returns a handle used for all later control:

```typescript
const handle = backend.play("assets/explosion.ogg", {
  volume: 0.8,
  loop: false,
  pitch: 1.0,
  pan: 0.0,            // -1 left … +1 right
  channel: "sfx",
  position: [x, y, z], // for positional sources
});

backend.setSourceVolume(handle.sourceId, 0.5);
backend.setSourcePitch(handle.sourceId, 1.2);
backend.setSourcePan(handle.sourceId, -0.4);
backend.stop(handle.sourceId);
// also: pause / resume / setSourceLoop / setSourcePosition / setSourceVelocity
```

Finished one-shots are reaped automatically on the next `update()` — call `backend.update(dt)` once per sim tick. Note the ABI detail: `pitch`/`pan` ride optional FFI exports, so a stale pre-export cdylib silently no-ops them (a warning is logged at load) — rebuild the native lib if pitch or pan does nothing.

## Positional audio

Spatial sources carry `position`, `velocity`, `minDistance`/`maxDistance`/`rolloffFactor`; the listener (`setListener`) carries position/orientation. On each backend `update()` the Kira backend computes stereo pan and distance attenuation for sources with `spatial: true` and applies the result to native playback. Four-component listener orientations are quaternions rotating world-forward `[0,0,-1]`; three-component orientations are treated as forward vectors.

The attenuation model is inverse-distance with a linear fade to silence at `maxDistance`: inside `minDistance` gain is 1, beyond `maxDistance` gain is 0, and `rolloffFactor` controls how quickly the inverse term falls between them. Automatic panning replaces the manual `pan` value for spatial sources; non-spatial sources continue to use their explicit `pan`. Velocity is retained for future Doppler support but is not currently audible.

An `audio-position` SAB channel schema exists for cross-thread sync, and the spatial math helpers (`computeDistanceAttenuation`, `computeSpatialPan`, `computeSpatialization`) are exported from `@downdraft/engine` for apps that need matching CPU-side behavior.

## Channels and mixing

Sources are tagged with a channel: `master`, `sfx`, `music`, `voice`, `ambient`, `ui`. With the current native cdylib these are real Kira mixer buses: the master bus is the parent of the five content buses, so master volume/mute and master effects affect the whole mix while channel volume/mute and channel effects affect only that channel. Older cdylibs lacking the optional channel-bus exports degrade to per-source volume multiplication; effects are unavailable in that compatibility mode.

`setChannelVolume(channel, v)` and `setChannelMuted(channel, bool)` cover the standard "music volume / sfx volume" settings sliders without touching individual sources. Moving an already-playing source with `setSourceChannel` re-spawns it on the destination bus at the same playback position because Kira sounds cannot migrate between tracks; expect at most a very small gap and prefer assigning the channel before playback.

### Mixer effects

The shared `AudioBackend` interface and `AudioMixer` wrapper support `reverb`, `lowpass`, `highpass`, `echo`, `distortion`, and `chorus` on the native Kira backend:

```typescript
const mixer = new AudioMixer(backend);
const reverb = mixer.addEffect("sfx", "reverb", {
  decay: 0.7,
  damping: 0.2,
  mix: 0.25,
});
mixer.updateEffect("sfx", reverb, { damping: 0.4 });
mixer.removeEffect("sfx", reverb);
```

`wet` and `dry` are independent post-effect gains. As a convenience, `params.mix` becomes a wet/dry crossfade when explicit `wet`/`dry` values are omitted (`wet = mix`, `dry = 1 - mix`); insert-style effects such as filters default to fully wet. `AudioMixer.addEffect` returns the backend-issued effect id, or `-1` when the backend cannot realize the effect — the failure is not hidden behind local bookkeeping state.

The generic parameter names map onto Kira's DSP as follows:

- `reverb`: `decay`/`feedback` → feedback, `damping` → damping, `stereoWidth`/`roomSize` → stereo width. `diffusion` is accepted for API compatibility but Kira's reverb has no equivalent parameter.
- `lowpass`/`highpass`: `cutoff`, `resonance`.
- `echo`: `delay` in seconds, `feedback` as linear amplitude.
- `distortion`: `drive` is a 0..1 intensity mapped to 0..24 dB; `threshold >= 0.5` selects hard clipping, otherwise soft clipping.
- `chorus`: `rate` in Hz and `depth` in 0..1, implemented as a custom modulated-delay effect because Kira does not ship a chorus primitive.

Changing DSP parameters other than wet/dry rebuilds that effect node, so echo/reverb tails reset; wet/dry-only updates do not. This favors simple dynamic mixing over clickless structural automation. `seek()` is implemented through the optional native seek export; a stale cdylib lacking it leaves seek as a no-op, as before.

## The `AudioEngine` convenience wrapper

`AudioEngine` (`core/src/audio/engine.ts`) wraps any `AudioBackend` with buffer bookkeeping, a mixer, and listener forwarding — useful when wiring audio manually instead of through the library descriptor:

```typescript
import { AudioEngine } from "@downdraft/engine";
import { KiraAudioBackend } from "@downdraft/engine/libraries/audio-kira";

const engine = new AudioEngine(new KiraAudioBackend());
await engine.init();
```

Alternative backends implement the `AudioBackend` interface (`core/src/audio/interface.ts`) and plug into the same wrapper.

## ECS components

For entity-driven audio, core registers two components:

- `AudioSource` — buffer id, volume/pitch/pan, loop, spatial flags + position/distance model, channel, autoplay. Factories: `createAudioSource(bufferId, opts)`, `createSpatialAudioSource(bufferId, opts)`, `createAmbientAudioSource(bufferId, opts)` (ambient = looping, non-spatial, `ambient` channel).
- `AudioListener` — the listener transform, typically following the camera.

These are data only — a small system of yours reconciles them with backend `play`/`stop`/position calls each tick.

## Integration notes

- Drive everything from the sim thread. The renderer never touches audio; positional data is inherently sim state.
- `backend.update(dt)` once per tick is required — it pumps the native mixer and reaps finished sources.
- Keep buffer ids stable — asset helpers key by path, so treat paths as part of the save/content contract when sounds are referenced by name.

## Further reading

- [Module System](/architecture/module-system/) — library auto-wiring and typed DI tokens
- [Engine Internals](/architecture/engine-internals/) — the sim-thread model audio lives in
- [ECS](/guides/ecs/) — driving audio components from systems
