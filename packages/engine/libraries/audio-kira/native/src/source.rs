use crate::engine::{amp_to_db, AudioEngine};
use kira::sound::static_sound::{StaticSoundData, StaticSoundSettings};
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

pub fn play(engine: &mut AudioEngine, buffer_id: i32, loop_sound: i32, volume: f32) -> i32 {
    let buffer = match engine.buffers.get(&(buffer_id as u32)) {
        Some(b) => b.clone(),
        None => return -1,
    };

    let mut settings = StaticSoundSettings::new().volume(amp_to_db(volume));
    if loop_sound != 0 {
        // `..` = the whole sound, looped indefinitely.
        settings = settings.loop_region(..);
    }

    let sound_data = buffer.with_settings(settings);

    match engine.manager.play(sound_data) {
        Ok(handle) => {
            let id = engine.next_sound_id;
            engine.next_sound_id += 1;
            engine.sounds.insert(id, handle);
            id as i32
        }
        Err(_) => -1,
    }
}

pub fn stop(engine: &mut AudioEngine, sound_id: i32) {
    if let Some(mut handle) = engine.sounds.remove(&(sound_id as u32)) {
        handle.stop(Tween::default());
    }
}

pub fn pause(engine: &mut AudioEngine, sound_id: i32) {
    if let Some(handle) = engine.sounds.get_mut(&(sound_id as u32)) {
        handle.pause(Tween::default());
    }
}

pub fn resume(engine: &mut AudioEngine, sound_id: i32) {
    if let Some(handle) = engine.sounds.get_mut(&(sound_id as u32)) {
        handle.resume(Tween::default());
    }
}

pub fn set_volume(engine: &mut AudioEngine, sound_id: i32, volume: f32) {
    if let Some(handle) = engine.sounds.get_mut(&(sound_id as u32)) {
        handle.set_volume(amp_to_db(volume), Tween::default());
    }
}

/// Multiplicative playback rate — 1.0 is unity, 2.0 is an octave up.
/// Affects both speed and pitch (tape-style varispeed).
pub fn set_playback_rate(engine: &mut AudioEngine, sound_id: i32, rate: f64) {
    if let Some(handle) = engine.sounds.get_mut(&(sound_id as u32)) {
        handle.set_playback_rate(PlaybackRate(rate.max(0.0)), Tween::default());
    }
}

/// -1.0 hard left .. 1.0 hard right.
pub fn set_panning(engine: &mut AudioEngine, sound_id: i32, pan: f32) {
    if let Some(handle) = engine.sounds.get_mut(&(sound_id as u32)) {
        handle.set_panning(Panning(pan.clamp(-1.0, 1.0)), Tween::default());
    }
}

pub fn is_playing(engine: &AudioEngine, sound_id: i32) -> bool {
    if let Some(handle) = engine.sounds.get(&(sound_id as u32)) {
        return handle.state().is_advancing();
    }
    false
}
