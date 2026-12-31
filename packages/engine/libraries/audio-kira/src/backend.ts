import type {
    AudioBackend,
    AudioBackendConfig,
    AudioBufferDesc,
    AudioChannel,
    AudioEffectDesc,
    AudioFormat,
    AudioListenerState,
    AudioSourceHandle,
} from "@downdraft/engine";
import { computeSpatialization, createLogger } from "@downdraft/engine";
import { findPackageRoot } from "@downdraft/engine/platform/pkg-root";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const log = createLogger();

/**
 * Native audio library interface — implemented by libdowndraft_audio
 * (the audio-kira Rust crate, loaded via bun:ffi through the
 * platform-native resolver). When the cdylib is absent the backend runs
 * in JS mode; init/decode errors fall back the same way.
 */
interface AudioLib {
  init(sampleRate: number, bufferSize: number): number;
  destroy(): number;
  loadBuffer(data: Uint8Array, format: number): number;
  unloadBuffer(bufferId: number): number;
  play(bufferId: number, loop: number, volume: number): number;
  stop(soundId: number): number;
  pause(soundId: number): number;
  resume(soundId: number): number;
  setVolume(soundId: number, volume: number): number;
  /** Absent when the loaded .so predates the playback-rate/panning exports. */
  setPlaybackRate?(soundId: number, rate: number): number;
  setPanning?(soundId: number, pan: number): number;
  setMasterVolume(volume: number): number;
  /** Optional channel-aware mixer bus exports. */
  playOnChannel?(bufferId: number, channel: number, loop: number, volume: number): number;
  setSoundChannel?(soundId: number, channel: number): number;
  seek?(soundId: number, positionSec: number): number;
  getPosition?(soundId: number): number;
  setChannelBusVolume?(channel: number, volume: number): number;
  addEffect?(channel: number, kind: number, p1: number, p2: number, p3: number, p4: number, wet: number, dry: number): number;
  removeEffect?(channel: number, effectId: number): number;
  updateEffect?(channel: number, effectId: number, kind: number, p1: number, p2: number, p3: number, p4: number, wet: number, dry: number): number;
  update(): number;
  isPlaying(soundId: number): number;
}

let audioLoadAttempted = false;
let isNativeAbiError: ((e: unknown) => boolean) | undefined;

async function loadAudioLib(): Promise<AudioLib | null> {
  if (audioLoadAttempted) return null;
  audioLoadAttempted = true;
  try {
    const platform = await import("@downdraft/platform-native");
    isNativeAbiError = platform.isNativeAbiError;
    const { assertNativeAbi, dlopen, EXPECTED_AUDIO_ABI, ptr, resolveNativeLibrary } = platform;
    const libPath = resolveNativeLibrary("downdraft_audio", {
      envVars: ["AUDIO_NATIVE_PATH"],
      crateDir: join(findPackageRoot(dirname(fileURLToPath(import.meta.url))), "libraries", "audio-kira", "native"),
      buildHint: 'run "bun run build:native" from the repo root',
      optional: true,
    });
    if (!libPath) {
      log.debug("audio-kira", "Using JS audio backend (no native library available).");
      return null;
    }
    assertNativeAbi(libPath, "downdraft_audio", EXPECTED_AUDIO_ABI);
    const s = dlopen(libPath, {
      dd_audio_init: { args: ["i32", "i32"], returns: "i32" },
      dd_audio_destroy: { args: [], returns: "i32" },
      dd_audio_load_buffer: { args: ["ptr", "u64", "i32"], returns: "i32" },
      dd_audio_unload_buffer: { args: ["i32"], returns: "i32" },
      dd_audio_play: { args: ["i32", "i32", "f32"], returns: "i32" },
      dd_audio_stop: { args: ["i32"], returns: "i32" },
      dd_audio_pause: { args: ["i32"], returns: "i32" },
      dd_audio_resume: { args: ["i32"], returns: "i32" },
      dd_audio_set_volume: { args: ["i32", "f32"], returns: "i32" },
      dd_audio_set_master_volume: { args: ["f32"], returns: "i32" },
      dd_audio_update: { args: [], returns: "i32" },
      dd_audio_is_playing: { args: ["i32"], returns: "i32" },
    }).symbols;
    // Optional exports — a stale .so lacking them still gives a working lib.
    const ext: Pick<AudioLib,
      | "setPlaybackRate" | "setPanning"
      | "playOnChannel" | "setSoundChannel" | "seek" | "getPosition" | "setChannelBusVolume"
      | "addEffect" | "removeEffect" | "updateEffect"
    > = {};
    try {
      const s2 = dlopen(libPath, {
        dd_audio_set_playback_rate: { args: ["i32", "f64"], returns: "i32" },
        dd_audio_set_panning: { args: ["i32", "f32"], returns: "i32" },
      }).symbols;
      ext.setPlaybackRate = (id, rate) => s2.dd_audio_set_playback_rate(id, rate);
      ext.setPanning = (id, pan) => s2.dd_audio_set_panning(id, pan);
    } catch {
      log.warn("audio-kira", "Native lib lacks playback-rate/panning exports — pitch and pan will be no-ops.");
    }
    try {
      const s3 = dlopen(libPath, {
        dd_audio_play_on_channel: { args: ["i32", "i32", "i32", "f32"], returns: "i32" },
        dd_audio_set_sound_channel: { args: ["i32", "i32"], returns: "i32" },
        dd_audio_seek: { args: ["i32", "f64"], returns: "i32" },
        dd_audio_get_position: { args: ["i32"], returns: "f64" },
        dd_audio_set_channel_volume: { args: ["i32", "f32"], returns: "i32" },
      }).symbols;
      ext.playOnChannel = (buffer, channel, loop, volume) => s3.dd_audio_play_on_channel(buffer, channel, loop, volume);
      ext.setSoundChannel = (id, channel) => s3.dd_audio_set_sound_channel(id, channel);
      ext.seek = (id, position) => s3.dd_audio_seek(id, position);
      ext.getPosition = (id) => s3.dd_audio_get_position(id);
      ext.setChannelBusVolume = (channel, volume) => s3.dd_audio_set_channel_volume(channel, volume);
    } catch {
      log.warn("audio-kira", "Native lib lacks channel-bus exports — channel volume/mute will be applied per source.");
    }
    try {
      const s4 = dlopen(libPath, {
        dd_audio_add_effect: { args: ["i32", "i32", "f64", "f64", "f64", "f64", "f32", "f32"], returns: "i32" },
        dd_audio_remove_effect: { args: ["i32", "i32"], returns: "i32" },
        dd_audio_update_effect: { args: ["i32", "i32", "i32", "f64", "f64", "f64", "f64", "f32", "f32"], returns: "i32" },
      }).symbols;
      ext.addEffect = (channel, kind, p1, p2, p3, p4, wet, dry) => s4.dd_audio_add_effect(channel, kind, p1, p2, p3, p4, wet, dry);
      ext.removeEffect = (channel, id) => s4.dd_audio_remove_effect(channel, id);
      ext.updateEffect = (channel, id, kind, p1, p2, p3, p4, wet, dry) => s4.dd_audio_update_effect(channel, id, kind, p1, p2, p3, p4, wet, dry);
    } catch {
      log.warn("audio-kira", "Native lib lacks mixer-effect exports — addEffect is unavailable.");
    }
    return {
      init: (sr, bs) => s.dd_audio_init(sr, bs),
      destroy: () => s.dd_audio_destroy(),
      // from_cursor copies the bytes — safe to hand over a transient view.
      loadBuffer: (data, format) => s.dd_audio_load_buffer(ptr(data), data.byteLength, format),
      unloadBuffer: (id) => s.dd_audio_unload_buffer(id),
      play: (b, loop, vol) => s.dd_audio_play(b, loop, vol),
      stop: (id) => s.dd_audio_stop(id),
      pause: (id) => s.dd_audio_pause(id),
      resume: (id) => s.dd_audio_resume(id),
      setVolume: (id, v) => s.dd_audio_set_volume(id, v),
      setPlaybackRate: ext.setPlaybackRate,
      setPanning: ext.setPanning,
      playOnChannel: ext.playOnChannel,
      setSoundChannel: ext.setSoundChannel,
      seek: ext.seek,
      getPosition: ext.getPosition,
      setChannelBusVolume: ext.setChannelBusVolume,
      addEffect: ext.addEffect,
      removeEffect: ext.removeEffect,
      updateEffect: ext.updateEffect,
      setMasterVolume: (v) => s.dd_audio_set_master_volume(v),
      update: () => s.dd_audio_update(),
      isPlaying: (id) => s.dd_audio_is_playing(id),
    };
  } catch (e) {
    const stale = isNativeAbiError?.(e) === true;
    const detail = stale ? (e as Error).message : `Native audio unavailable (${e}) — using JS backend.`;
    if (stale) log.warn("audio-kira", `${detail} — using JS backend.`);
    else log.debug("audio-kira", detail);
    return null;
  }
}

interface InternalSource {
  handle: AudioSourceHandle;
  nativeSoundId: number;
  effectiveVolume?: number;
  effectivePan?: number;
}

const FORMAT_MAP: Record<AudioFormat, number> = {
  wav: 0,
  ogg: 1,
  mp3: 2,
  flac: 3,
};

/**
 * Container sniffing — the asset loader round-trips whole encoded files
 * (header bytes included), but synthesized buffers arrive as raw f32 PCM
 * with no container. Symphonia probes the bytes, so raw PCM has to be
 * wrapped in a RIFF/WAVE header or decode silently fails.
 */
function looksLikeContainer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const b = bytes;
  const tag = (b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!;
  if (tag === 0x52494646 || tag === 0x4f676753 || tag === 0x664c6143) return true; // RIFF / OggS / fLaC
  if ((tag >>> 8) === 0x494433) return true; // "ID3" — tagged mp3
  return b[0] === 0xff && (b[1]! & 0xe0) === 0xe0; // mp3 frame sync
}

/** Wrap f32 PCM in a minimal RIFF/WAVE header (format tag 3 = IEEE float). */
function encodeWavF32(samples: Float32Array, sampleRate: number, channels: number): Uint8Array {
  const dataBytes = samples.byteLength;
  const out = new Uint8Array(44 + dataBytes);
  const v = new DataView(out.buffer);
  const wr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
  wr(0, "RIFF"); v.setUint32(4, 36 + dataBytes, true); wr(8, "WAVE");
  wr(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 3, true);                            // WAVE_FORMAT_IEEE_FLOAT
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 4, true);    // byte rate
  v.setUint16(32, channels * 4, true);                 // block align
  v.setUint16(34, 32, true);                           // bits per sample
  wr(36, "data"); v.setUint32(40, dataBytes, true);
  out.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), 44);
  return out;
}

const CHANNEL_VOLUMES: Record<AudioChannel, number> = {
  master: 1.0,
  sfx: 0.8,
  music: 0.7,
  voice: 0.9,
  ambient: 0.6,
  ui: 0.8,
};

const CHANNEL_MUTED: Record<AudioChannel, boolean> = {
  master: false,
  sfx: false,
  music: false,
  voice: false,
  ambient: false,
  ui: false,
};

const CHANNEL_IDS: Record<AudioChannel, number> = {
  master: 0,
  sfx: 1,
  music: 2,
  voice: 3,
  ambient: 4,
  ui: 5,
};

const EFFECT_KINDS: Record<AudioEffectDesc["type"], number> = {
  reverb: 0,
  lowpass: 1,
  highpass: 2,
  echo: 3,
  distortion: 4,
  chorus: 5,
};

function param(params: Record<string, number>, names: string[], fallback: number): number {
  for (let i = 0; i < names.length; i++) {
    const value = params[names[i]!];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return fallback;
}

/**
 * Pack the public effect description into the fixed numeric FFI slots. The
 * generic API predates this backend and uses a few DAW-style names that do
 * not line up one-to-one with Kira's DSP parameters; the mapping is documented
 * in the audio guide. Unknown/unsupported combinations fail rather than
 * becoming silent no-ops.
 */
function packEffect(effect: AudioEffectDesc): [number, number, number, number, number, number, number] | null {
  const kind = EFFECT_KINDS[effect.type];
  const p = effect.params ?? {};
  let p1 = 0, p2 = 0, p3 = 0, p4 = 0;
  switch (effect.type) {
    case "reverb":
      p1 = param(p, ["decay", "feedback"], 0.5);
      p2 = param(p, ["damping"], 0.1);
      p3 = param(p, ["stereoWidth", "roomSize"], 0.5);
      break;
    case "lowpass":
    case "highpass":
      p1 = param(p, ["cutoff"], effect.type === "lowpass" ? 1000 : 100);
      p2 = param(p, ["resonance"], 0.1);
      break;
    case "echo":
      p1 = param(p, ["delay"], 0.3);
      p2 = param(p, ["feedback"], 0.4);
      break;
    case "distortion":
      p1 = param(p, ["drive"], 0.5);
      p2 = param(p, ["threshold"], 0.1);
      break;
    case "chorus":
      p1 = param(p, ["rate"], 0.5);
      p2 = param(p, ["depth"], 0.3);
      break;
    default:
      return null;
  }

  // wet/dry are independent post-effect gains in the dynamic chain. `mix` is
  // a convenience crossfade used only when callers did not explicitly choose
  // wet/dry. Without either, an insert effect defaults to fully wet.
  const mix = typeof p.mix === "number" && Number.isFinite(p.mix) ? p.mix : undefined;
  const explicitWet = typeof effect.wet === "number" && Number.isFinite(effect.wet);
  const explicitDry = typeof effect.dry === "number" && Number.isFinite(effect.dry);
  const wet = explicitWet ? effect.wet! : (mix ?? 1);
  const dry = explicitDry ? effect.dry! : (!explicitWet && mix !== undefined ? 1 - mix : 0);
  return [kind, p1, p2, p3, p4, Math.max(0, wet), Math.max(0, dry)];
}

export class KiraAudioBackend implements AudioBackend {
  readonly name = "kira";
  readonly version = "0.1.0";

  private lib: AudioLib | null = null;
  private buffers: Map<string, AudioBufferDesc> = new Map();
  private sources: Map<number, InternalSource> = new Map();
  private listener: AudioListenerState = {
    position: [0, 0, 0],
    orientation: [0, 0, 0, 1],
    velocity: [0, 0, 0],
    gain: 1.0,
  };
  private nextSourceId = 1;
  private initialized = false;
  private destroyed = false;
  private spatialEnabled = true;
  private channelVolumes: Record<AudioChannel, number> = { ...CHANNEL_VOLUMES };
  private channelMuted: Record<AudioChannel, boolean> = { ...CHANNEL_MUTED };
  private effects: Map<string, { channel: AudioChannel; effect: AudioEffectDesc }> = new Map();

  private get hasChannelBuses(): boolean {
    return !!this.lib?.playOnChannel && !!this.lib.setChannelBusVolume;
  }

  async init(config: AudioBackendConfig): Promise<void> {
    if (this.initialized) return;
    this.spatialEnabled = config.spatialEnabled;
    this.lib = await loadAudioLib();

    if (this.lib) {
      const result = this.lib.init(config.sampleRate, config.bufferSize);
      if (result !== 0) {
        log.warn("audio-kira", "Native init failed, falling back to JS mode");
        this.lib = null;
      }
    }

    this.initialized = true;
    if (this.hasChannelBuses) {
      (Object.keys(CHANNEL_IDS) as AudioChannel[]).forEach((channel) => {
        this.applyNativeChannelVolume(channel);
      });
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  loadBuffer(desc: AudioBufferDesc): void {
    const id = desc.id;
    const format = typeof desc.format === "string" ? desc.format : "wav";
    const samples = desc.samples;

    let nativeBufferId = -1;
    if (this.lib) {
      let data = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
      if (!looksLikeContainer(data)) {
        data = encodeWavF32(samples, desc.sampleRate ?? 44100, desc.channels ?? 2);
      }
      const result = this.lib.loadBuffer(data, FORMAT_MAP[format as AudioFormat] ?? 0);
      if (result > 0) {
        nativeBufferId = result;
      }
    }

    const buffer: AudioBufferDesc = {
      id,
      format,
      sampleRate: desc.sampleRate ?? 44100,
      channels: desc.channels ?? 2,
      samples,
      duration: samples.length / (desc.sampleRate ?? 44100),
    };

    (buffer as unknown as { _nativeId?: number })._nativeId = nativeBufferId;
    this.buffers.set(id, buffer);
  }

  unloadBuffer(bufferId: string | number): void {
    const buffer = this.buffers.get(String(bufferId));
    if (!buffer) return;
    if (this.lib) {
      const nativeId = (buffer as unknown as { _nativeId?: number })._nativeId;
      if (nativeId && nativeId > 0) {
        this.lib.unloadBuffer(nativeId);
      }
    }
    this.buffers.delete(String(bufferId));
  }

  getBuffer(bufferId: string | number): AudioBufferDesc | undefined {
    return this.buffers.get(String(bufferId));
  }

  private computeEffectiveLevels(handle: AudioSourceHandle): { volume: number; pan: number } {
    const channel = handle.channel ?? "master";
    const useNativeBuses = this.hasChannelBuses;
    const masterVol = useNativeBuses ? 1 : (this.channelVolumes.master ?? 1) * (this.channelMuted.master ? 0 : 1);
    const channelVol = useNativeBuses || channel === "master" ? 1 : this.channelVolumes[channel] ?? 1.0;
    const muted = !useNativeBuses && channel !== "master" && (this.channelMuted[channel] ?? false);
    let spatialGain = 1;
    let pan = handle.pan ?? 0;

    if (this.spatialEnabled && handle.spatial) {
      const spatial = computeSpatialization(
        handle.position ?? [0, 0, 0],
        this.listener,
        handle.minDistance ?? 1,
        handle.maxDistance ?? 100,
        handle.rolloffFactor ?? 1,
      );
      spatialGain = spatial.gain;
      pan = spatial.pan;
    }

    return {
      volume: (handle.volume ?? 1) * masterVol * channelVol * spatialGain * (this.listener.gain ?? 1) * (muted ? 0 : 1),
      pan,
    };
  }

  private applySourceLevels(source: InternalSource): void {
    const levels = this.computeEffectiveLevels(source.handle);
    const volumeChanged = source.effectiveVolume === undefined || Math.abs(levels.volume - source.effectiveVolume) > 1e-4;
    const panChanged = source.effectivePan === undefined || Math.abs(levels.pan - source.effectivePan) > 1e-4;
    source.effectiveVolume = levels.volume;
    source.effectivePan = levels.pan;
    if (!this.lib || source.nativeSoundId <= 0) return;
    if (volumeChanged) this.lib.setVolume(source.nativeSoundId, levels.volume);
    if (panChanged) this.lib.setPanning?.(source.nativeSoundId, levels.pan);
  }

  play(bufferId: string | number, opts?: Partial<AudioSourceHandle>): AudioSourceHandle {
    const buffer = this.buffers.get(String(bufferId));
    if (!buffer) throw new Error(`Audio buffer ${bufferId} not found`);

    const sourceId = this.nextSourceId++;
    const handle: AudioSourceHandle = {
      sourceId,
      bufferId,
      playing: true,
      paused: false,
      loop: opts?.loop ?? false,
      volume: opts?.volume ?? 1.0,
      pitch: opts?.pitch ?? 1.0,
      pan: opts?.pan ?? 0.0,
      spatial: opts?.spatial ?? true,
      position: opts?.position ?? [0, 0, 0],
      velocity: opts?.velocity ?? [0, 0, 0],
      minDistance: opts?.minDistance ?? 1.0,
      maxDistance: opts?.maxDistance ?? 100.0,
      rolloffFactor: opts?.rolloffFactor ?? 1.0,
      channel: opts?.channel ?? "sfx",
    };

    const initialLevels = this.computeEffectiveLevels(handle);
    let nativeSoundId = -1;
    if (this.lib) {
      const nativeBufferId = (buffer as unknown as { _nativeId?: number })._nativeId;
      if (nativeBufferId && nativeBufferId > 0) {
        nativeSoundId = this.hasChannelBuses
          ? this.lib.playOnChannel!(nativeBufferId, CHANNEL_IDS[handle.channel ?? "sfx"] ?? 1, handle.loop ? 1 : 0, initialLevels.volume)
          : this.lib.play(nativeBufferId, handle.loop ? 1 : 0, initialLevels.volume);
        if (nativeSoundId > 0) {
          if ((handle.pitch ?? 1) !== 1) this.lib.setPlaybackRate?.(nativeSoundId, handle.pitch!);
          if (initialLevels.pan !== 0) this.lib.setPanning?.(nativeSoundId, initialLevels.pan);
        }
      }
    }

    this.sources.set(sourceId, {
      handle,
      nativeSoundId,
      effectiveVolume: initialLevels.volume,
      effectivePan: initialLevels.pan,
    });
    return handle;
  }

  stop(sourceId: number | AudioSourceHandle): void {
    const id = typeof sourceId === "number" ? sourceId : sourceId.sourceId ?? -1;
    const source = this.sources.get(id);
    if (!source) return;
    if (this.lib && source.nativeSoundId > 0) {
      this.lib.stop(source.nativeSoundId);
    }
    source.handle.playing = false;
    this.sources.delete(id);
  }

  pause(sourceId?: number | AudioSourceHandle): void {
    if (sourceId === undefined) return;
    const id = typeof sourceId === "number" ? sourceId : sourceId.sourceId ?? -1;
    const source = this.sources.get(id);
    if (!source) return;
    if (this.lib && source.nativeSoundId > 0) {
      this.lib.pause(source.nativeSoundId);
    }
    source.handle.playing = false;
    source.handle.paused = true;
  }

  resume(sourceId?: number | AudioSourceHandle): void {
    if (sourceId === undefined) return;
    const id = typeof sourceId === "number" ? sourceId : sourceId.sourceId ?? -1;
    const source = this.sources.get(id);
    if (!source) return;
    if (this.lib && source.nativeSoundId > 0) {
      this.lib.resume(source.nativeSoundId);
    }
    source.handle.playing = true;
    source.handle.paused = false;
  }

  seek(sourceId: number, positionSec: number): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    if (this.lib && source.nativeSoundId > 0) {
      this.lib.seek?.(source.nativeSoundId, Math.max(0, positionSec));
    }
  }

  setSourceVolume(sourceId: number, volume: number): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.volume = volume;
    this.applySourceLevels(source);
  }

  setSourcePitch(sourceId: number, pitch: number): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.pitch = pitch;
    if (this.lib && source.nativeSoundId > 0) {
      this.lib.setPlaybackRate?.(source.nativeSoundId, pitch);
    }
  }

  setSourcePan(sourceId: number, pan: number): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.pan = pan;
    this.applySourceLevels(source);
  }

  setSourceLoop(sourceId: number, loop: boolean): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.loop = loop;
  }

  setSourcePosition(sourceId: number, pos: [number, number, number]): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.position = pos;
    this.applySourceLevels(source);
  }

  setSourceVelocity(sourceId: number, vel: [number, number, number]): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.velocity = vel;
  }

  setSourceSpatial(sourceId: number, spatial: boolean): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.spatial = spatial;
    this.applySourceLevels(source);
  }

  setSourceDistanceModel(sourceId: number, minDist: number, maxDist: number, rolloff: number): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.minDistance = minDist;
    source.handle.maxDistance = maxDist;
    source.handle.rolloffFactor = rolloff;
    this.applySourceLevels(source);
  }

  setSourceChannel(sourceId: number, channel: AudioChannel): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.handle.channel = channel;
    if (this.hasChannelBuses && this.lib && source.nativeSoundId > 0) {
      this.lib.setSoundChannel?.(source.nativeSoundId, CHANNEL_IDS[channel] ?? 1);
    }
    this.applySourceLevels(source);
  }

  getSourceState(sourceId: number): AudioSourceHandle | null {
    const source = this.sources.get(sourceId);
    if (!source) return null;

    if (this.lib && source.nativeSoundId > 0) {
      const playing = this.lib.isPlaying(source.nativeSoundId);
      if (playing === 0 && source.handle.playing) {
        source.handle.playing = false;
      }
    }

    return { ...source.handle };
  }

  getActiveSources(): AudioSourceHandle[] {
    const active: AudioSourceHandle[] = [];
    for (const [sourceId, source] of this.sources.entries()) {
      if (this.lib && source.nativeSoundId > 0) {
        const playing = this.lib.isPlaying(source.nativeSoundId);
        if (playing === 0) {
          source.handle.playing = false;
          this.sources.delete(sourceId);
          continue;
        }
      }
      active.push({ ...source.handle });
    }
    return active;
  }

  setListener(listener: AudioListenerState): void {
    this.listener = { ...listener };
    for (const [, source] of this.sources.entries()) {
      this.applySourceLevels(source);
    }
  }

  getListener(): AudioListenerState {
    return { ...this.listener };
  }

  private applyNativeChannelVolume(channel: AudioChannel): void {
    if (!this.lib) return;
    const effective = (this.channelMuted[channel] ?? false) ? 0 : this.channelVolumes[channel] ?? 1;
    if (this.lib.setChannelBusVolume) {
      this.lib.setChannelBusVolume(CHANNEL_IDS[channel] ?? 0, effective);
    } else if (channel === "master") {
      this.lib.setMasterVolume(effective);
    }
  }

  setChannelVolume(channel: AudioChannel, volume: number): void {
    this.channelVolumes[channel] = volume;
    this.applyNativeChannelVolume(channel);
    if (this.hasChannelBuses) return;
    for (const [, source] of this.sources.entries()) {
      if (channel === "master" || source.handle.channel === channel) {
        this.applySourceLevels(source);
      }
    }
  }

  setChannelMuted(channel: AudioChannel, muted: boolean): void {
    this.channelMuted[channel] = muted;
    this.applyNativeChannelVolume(channel);
    if (this.hasChannelBuses) return;
    for (const [, source] of this.sources.entries()) {
      if (channel === "master" || source.handle.channel === channel) {
        this.applySourceLevels(source);
      }
    }
  }

  getChannelVolume(channel: AudioChannel): number {
    return this.channelVolumes[channel] ?? 1.0;
  }

  isChannelMuted(channel: AudioChannel): boolean {
    return this.channelMuted[channel] ?? false;
  }

  addEffect(channel: AudioChannel, effect: AudioEffectDesc): number {
    if (!this.lib?.addEffect) return -1;
    const packed = packEffect(effect);
    if (!packed) return -1;
    const [kind, p1, p2, p3, p4, wet, dry] = packed;
    const id = this.lib.addEffect(CHANNEL_IDS[channel] ?? 0, kind, p1, p2, p3, p4, wet, dry);
    if (id >= 0) {
      this.effects.set(`${channel}:${id}`, {
        channel,
        effect: { ...effect, params: { ...effect.params }, wet, dry },
      });
    }
    return id;
  }

  removeEffect(channel: AudioChannel, effectId: number): void {
    this.lib?.removeEffect?.(CHANNEL_IDS[channel] ?? 0, effectId);
    this.effects.delete(`${channel}:${effectId}`);
  }

  updateEffect(channel: AudioChannel, effectId: number, params: Record<string, number>): void {
    const key = `${channel}:${effectId}`;
    const stored = this.effects.get(key);
    if (!stored || !this.lib?.updateEffect) return;
    stored.effect.params = { ...stored.effect.params, ...params };
    const packed = packEffect(stored.effect);
    if (!packed) return;
    const [kind, p1, p2, p3, p4, wet, dry] = packed;
    this.lib.updateEffect(CHANNEL_IDS[channel] ?? 0, effectId, kind, p1, p2, p3, p4, wet, dry);
  }

  update(_dt: number): void {
    if (this.lib) {
      this.lib.update();
    }
    for (const [sourceId, source] of this.sources.entries()) {
      if (this.lib && source.nativeSoundId > 0) {
        const playing = this.lib.isPlaying(source.nativeSoundId);
        if (playing === 0) {
          source.handle.playing = false;
          this.sources.delete(sourceId);
          continue;
        }
      }
      this.applySourceLevels(source);
    }
  }

  syncPositions(positionBuffer: Float32Array, sourceCount: number): void {
    let idx = 0;
    for (const [, source] of this.sources.entries()) {
      if (idx >= sourceCount) break;
      if (!source.handle.spatial) continue;
      const offset = idx * 3;
      if (offset + 2 < positionBuffer.length) {
        positionBuffer[offset] = source.handle.position?.[0] ?? 0;
        positionBuffer[offset + 1] = source.handle.position?.[1] ?? 0;
        positionBuffer[offset + 2] = source.handle.position?.[2] ?? 0;
      }
      idx++;
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const [, source] of this.sources.entries()) {
      if (this.lib && source.nativeSoundId > 0) {
        this.lib.stop(source.nativeSoundId);
      }
    }
    this.sources.clear();
    this.effects.clear();
    for (const buffer of this.buffers.values()) {
      if (this.lib) {
        const nativeId = (buffer as unknown as { _nativeId?: number })._nativeId;
        if (nativeId && nativeId > 0) {
          this.lib.unloadBuffer(nativeId);
        }
      }
    }
    this.buffers.clear();
    if (this.lib) {
      this.lib.destroy();
    }
    this.initialized = false;
  }
}
