# `@downdraft/engine/libraries/audio-kira`

Audio engine backend (Kira) — spatial audio, channel mixer buses, mixer effects, music, and SFX playback wired as an engine library.

## Install

```sh
bun add @downdraft/engine/libraries/audio-kira
```

## Key exports

- `AudioEngineTok`
- `AudioKiraLib`
- `KiraAudioBackend` (native channel buses plus reverb/filter/echo/distortion/chorus effects when the current cdylib is available)

See the [Downdraft engine repository](https://github.com/knackstedt/downdraft) for architecture docs and examples.
