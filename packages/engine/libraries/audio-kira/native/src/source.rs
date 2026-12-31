use crate::engine::{amp_to_db, AudioEngine, SoundEntry};
use kira::sound::static_sound::{StaticSoundData, StaticSoundHandle, StaticSoundSettings};
use kira::sound::PlaybackPosition;
use kira::{Panning, PlaybackRate, Tween};
use std::io::Cursor;

// `format` is retained for FFI stability — kira's symphonia probe
// auto-detects the container (wav/ogg/mp3/flac) from the bytes.
pub fn decode_buffer(data: &[u8], _format: i32) -> Option<StaticSoundData> {
    StaticSoundData::from_cursor(Cursor::new(data.to_vec())).ok()
}

pub fn insert_buffer(engine: &mut AudioEngine, sound_data: StaticSoundData) -> i32 {
    let id = engine.next_buffer_id;
    engine.next_buffer_id += 1;
    engine.buffers.insert(id, sound_data);
    id as i32
}

fn spawn_sound(
    engine: &mut AudioEngine,
    buffer_id: i32,
    channel: i32,
    loop_sound: bool,
    volume: f32,
    playback_rate: f64,
    panning: f32,
    start_position: f64,
) -> Option<StaticSoundHandle> {
    let buffer = engine.buffers.get(&(buffer_id as u32))?.clone();

    let mut settings = StaticSoundSettings::new()
        .volume(amp_to_db(volume))
        .playback_rate(PlaybackRate(playback_rate.max(0.0)))
        .panning(Panning(panning.clamp(-1.0, 1.0)));
    if loop_sound {
        // `..` = the whole sound, looped indefinitely.
        settings = settings.loop_region(..);
    }
    if start_position > 0.0 {
        settings = settings.start_position(PlaybackPosition::Seconds(start_position));
    }

    let sound_data = buffer.with_settings(settings);
    let channel = if (0..=5).contains(&channel) {
        channel
    } else {
        1
    };
    let result = if channel == 0 {
        engine.master_track.play(sound_data)
    } else if let Some(track) = engine.channel_tracks.get_mut(&channel) {
        track.play(sound_data)
    } else {
        engine.master_track.play(sound_data)
    };
    result.ok()
}

fn insert_sound(
    engine: &mut AudioEngine,
    sound_id: u32,
    buffer_id: i32,
    channel: i32,
    loop_sound: bool,
    volume: f32,
    playback_rate: f64,
    panning: f32,
    start_position: f64,
) -> bool {
    let Some(handle) = spawn_sound(
        engine,
        buffer_id,
        channel,
        loop_sound,
        volume,
        playback_rate,
        panning,
        start_position,
    ) else {
        return false;
    };
    engine.sounds.insert(
        sound_id,
        SoundEntry {
            handle,
            buffer_id: buffer_id as u32,
            channel,
            loop_sound,
            volume,
            playback_rate,
            panning,
        },
    );
    true
}

/// Compatibility playback entry point. Older FFI clients have no channel
/// argument; route them to sfx, which is the JS backend's historical default
/// channel for newly played handles.
pub fn play(engine: &mut AudioEngine, buffer_id: i32, loop_sound: i32, volume: f32) -> i32 {
    play_on_channel(engine, buffer_id, 1, loop_sound, volume)
}

pub fn play_on_channel(
    engine: &mut AudioEngine,
    buffer_id: i32,
    channel: i32,
    loop_sound: i32,
    volume: f32,
) -> i32 {
    let id = engine.next_sound_id;
    if insert_sound(
        engine,
        id,
        buffer_id,
        channel,
        loop_sound != 0,
        volume,
        1.0,
        0.0,
        0.0,
    ) {
        engine.next_sound_id += 1;
        id as i32
    } else {
        -1
    }
}

pub fn set_sound_channel(engine: &mut AudioEngine, sound_id: i32, channel: i32) -> bool {
    let Some(mut entry) = engine.sounds.remove(&(sound_id as u32)) else {
        return false;
    };
    if entry.channel == channel {
        engine.sounds.insert(sound_id as u32, entry);
        return true;
    }

    // Kira sounds cannot migrate between mixer tracks. Re-spawn at the same
    // playback position; this is a rare operation and preserves the public
    // handle identity even though there may be a tiny audible gap.
    let position = entry.handle.position();
    entry.handle.stop(Tween::default());
    insert_sound(
        engine,
        sound_id as u32,
        entry.buffer_id as i32,
        channel,
        entry.loop_sound,
        entry.volume,
        entry.playback_rate,
        entry.panning,
        position,
    )
}

pub fn stop(engine: &mut AudioEngine, sound_id: i32) {
    if let Some(mut entry) = engine.sounds.remove(&(sound_id as u32)) {
        entry.handle.stop(Tween::default());
    }
}

pub fn pause(engine: &mut AudioEngine, sound_id: i32) {
    if let Some(entry) = engine.sounds.get_mut(&(sound_id as u32)) {
        entry.handle.pause(Tween::default());
    }
}

pub fn resume(engine: &mut AudioEngine, sound_id: i32) {
    if let Some(entry) = engine.sounds.get_mut(&(sound_id as u32)) {
        entry.handle.resume(Tween::default());
    }
}

pub fn set_volume(engine: &mut AudioEngine, sound_id: i32, volume: f32) {
    if let Some(entry) = engine.sounds.get_mut(&(sound_id as u32)) {
        entry.volume = volume;
        entry.handle.set_volume(amp_to_db(volume), Tween::default());
    }
}

/// Multiplicative playback rate — 1.0 is unity, 2.0 is an octave up.
/// Affects both speed and pitch (tape-style varispeed).
pub fn set_playback_rate(engine: &mut AudioEngine, sound_id: i32, rate: f64) {
    if let Some(entry) = engine.sounds.get_mut(&(sound_id as u32)) {
        entry.playback_rate = rate.max(0.0);
        entry
            .handle
            .set_playback_rate(PlaybackRate(entry.playback_rate), Tween::default());
    }
}

/// -1.0 hard left .. 1.0 hard right.
pub fn set_panning(engine: &mut AudioEngine, sound_id: i32, pan: f32) {
    if let Some(entry) = engine.sounds.get_mut(&(sound_id as u32)) {
        entry.panning = pan.clamp(-1.0, 1.0);
        entry
            .handle
            .set_panning(Panning(entry.panning), Tween::default());
    }
}

pub fn seek(engine: &mut AudioEngine, sound_id: i32, position: f64) {
    if let Some(entry) = engine.sounds.get_mut(&(sound_id as u32)) {
        entry.handle.seek_to(position.max(0.0));
    }
}

pub fn position(engine: &AudioEngine, sound_id: i32) -> f64 {
    engine
        .sounds
        .get(&(sound_id as u32))
        .map(|entry| entry.handle.position())
        .unwrap_or(-1.0)
}

pub fn is_playing(engine: &AudioEngine, sound_id: i32) -> bool {
    if let Some(entry) = engine.sounds.get(&(sound_id as u32)) {
        return entry.handle.state().is_advancing();
    }
    false
}
