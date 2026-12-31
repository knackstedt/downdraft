import { describe, expect, it } from "bun:test";
import type { AudioEffectDesc } from "@downdraft/engine";
import { KiraAudioBackend } from "./backend";

type Call = unknown[];

function makeNativeLib() {
  const calls: Record<string, Call[]> = {
    playOnChannel: [],
    setChannelBusVolume: [],
    addEffect: [],
    updateEffect: [],
    removeEffect: [],
    setSoundChannel: [],
    seek: [],
  };
  let nextEffectId = 1;
  const lib = {
    init: () => 0,
    destroy: () => 0,
    loadBuffer: () => 42,
    unloadBuffer: () => 0,
    play: () => 10,
    stop: () => 0,
    pause: () => 0,
    resume: () => 0,
    setVolume: () => 0,
    setPlaybackRate: () => 0,
    setPanning: () => 0,
    setMasterVolume: () => 0,
    playOnChannel: (...args: unknown[]) => { calls.playOnChannel.push(args); return 10; },
    setSoundChannel: (...args: unknown[]) => { calls.setSoundChannel.push(args); return 0; },
    seek: (...args: unknown[]) => { calls.seek.push(args); return 0; },
    getPosition: () => 0,
    setChannelBusVolume: (...args: unknown[]) => { calls.setChannelBusVolume.push(args); return 0; },
    addEffect: (...args: unknown[]) => { calls.addEffect.push(args); return nextEffectId++; },
    removeEffect: (...args: unknown[]) => { calls.removeEffect.push(args); return 0; },
    updateEffect: (...args: unknown[]) => { calls.updateEffect.push(args); return 0; },
    update: () => 0,
    isPlaying: () => 1,
  };
  return { lib, calls };
}

function backendWithLib(lib: unknown): KiraAudioBackend {
  const backend = new KiraAudioBackend();
  (backend as unknown as { lib: unknown }).lib = lib;
  return backend;
}

function loadTone(backend: KiraAudioBackend): string {
  const samples = new Float32Array(128);
  backend.loadBuffer({ id: "tone", format: "wav", sampleRate: 44100, channels: 1, samples });
  return "tone";
}

describe("KiraAudioBackend mixer buses and effects", () => {
  it("returns -1 for effects when native effect DSP is unavailable", () => {
    const backend = new KiraAudioBackend();
    expect(backend.addEffect("sfx", { type: "lowpass", params: { cutoff: 500 } })).toBe(-1);
  });

  it("routes playback through numeric channel buses", () => {
    const { lib, calls } = makeNativeLib();
    const backend = backendWithLib(lib);
    loadTone(backend);

    backend.play("tone", { channel: "music", spatial: false, volume: 0.5 });

    expect(calls.playOnChannel).toHaveLength(1);
    expect(calls.playOnChannel[0]![0]).toBe(42);
    expect(calls.playOnChannel[0]![1]).toBe(2);
    // Channel gain belongs to the native bus, so it is not multiplied into the source.
    expect(calls.playOnChannel[0]![3]).toBe(0.5);
  });

  it("applies channel volume and mute to the native bus", () => {
    const { lib, calls } = makeNativeLib();
    const backend = backendWithLib(lib);

    backend.setChannelVolume("voice", 0.4);
    backend.setChannelMuted("voice", true);
    backend.setChannelMuted("voice", false);

    expect(calls.setChannelBusVolume).toEqual([[3, 0.4], [3, 0], [3, 0.4]]);
  });

  it("packs lowpass effects into the native numeric contract", () => {
    const { lib, calls } = makeNativeLib();
    const backend = backendWithLib(lib);

    const id = backend.addEffect("sfx", {
      type: "lowpass",
      params: { cutoff: 440, resonance: 0.2 },
      wet: 0.8,
      dry: 0.2,
    });

    expect(id).toBe(1);
    expect(calls.addEffect[0]).toEqual([1, 1, 440, 0.2, 0, 0, 0.8, 0.2]);
  });

  it("uses params.mix as a wet/dry crossfade when explicit gains are omitted", () => {
    const { lib, calls } = makeNativeLib();
    const backend = backendWithLib(lib);

    backend.addEffect("ambient", { type: "echo", params: { delay: 0.125, feedback: 0.25, mix: 0.25 } });

    expect(calls.addEffect[0]).toEqual([4, 3, 0.125, 0.25, 0, 0, 0.25, 0.75]);
  });

  it("updates stored effect parameters without losing wet/dry gains", () => {
    const { lib, calls } = makeNativeLib();
    const backend = backendWithLib(lib);
    const effect: AudioEffectDesc = {
      type: "highpass",
      params: { cutoff: 100, resonance: 0.1 },
      wet: 0.7,
      dry: 0.3,
    };
    const id = backend.addEffect("ui", effect);

    backend.updateEffect("ui", id, { cutoff: 220 });

    expect(calls.updateEffect).toHaveLength(1);
    expect(calls.updateEffect[0]).toEqual([5, id, 2, 220, 0.1, 0, 0, 0.7, 0.3]);
  });

  it("forwards removal, channel migration, and seek to native", () => {
    const { lib, calls } = makeNativeLib();
    const backend = backendWithLib(lib);
    loadTone(backend);
    const handle = backend.play("tone", { channel: "sfx", spatial: false });
    const effectId = backend.addEffect("sfx", { type: "chorus", params: { rate: 0.6, depth: 0.4 } });

    backend.setSourceChannel(handle.sourceId!, "voice");
    backend.seek(handle.sourceId!, 1.25);
    backend.removeEffect("sfx", effectId);

    expect(calls.setSoundChannel).toEqual([[10, 3]]);
    expect(calls.seek).toEqual([[10, 1.25]]);
    expect(calls.removeEffect).toEqual([[1, effectId]]);
  });
});
