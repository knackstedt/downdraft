#![deny(clippy::print_stdout, clippy::print_stderr)]
mod direct_backend;
mod effects;
mod engine;
mod mixer;
mod source;

downdraft_native_log::dd_native_log_export!();

use effects::EffectSpec;
use engine::AudioEngine;
use std::os::raw::{c_double, c_float, c_int};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Mutex, MutexGuard};

static AUDIO_STATE: Mutex<Option<AudioEngine>> = Mutex::new(None);

/// Lock the process-global engine state, recovering from poisoning. Poisoning
/// must never make audio destruction impossible — a decode/play panic on one
/// thread cannot be allowed to strand a live output stream.
fn lock_audio_state() -> MutexGuard<'static, Option<AudioEngine>> {
    AUDIO_STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Run an FFI body with panic isolation — a Rust panic must never unwind
/// across the FFI boundary. Returns -2 on panic.
fn ffi<F>(f: F) -> c_int
where
    F: FnOnce() -> c_int,
{
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(-2)
}

fn ffi_double<F>(f: F) -> c_double
where
    F: FnOnce() -> c_double,
{
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(-2.0)
}

#[no_mangle]
pub extern "C" fn dd_audio_init(sample_rate: c_int, buffer_size: c_int) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        if state.is_some() {
            return 0;
        }
        match AudioEngine::new(sample_rate.max(0) as u32, buffer_size.max(0) as u32) {
            Ok(s) => {
                *state = Some(s);
                0
            }
            Err(_) => -1,
        }
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_destroy() -> c_int {
    ffi(|| {
        // Take ownership before stopping/dropping. In particular, cpal stream
        // teardown must not run while AUDIO_STATE is held: backend threads and
        // shutdown paths otherwise have a mutex-ordering deadlock risk.
        let engine = {
            let mut state = lock_audio_state();
            state.take()
        };
        if let Some(mut engine) = engine {
            let immediate = kira::Tween {
                duration: std::time::Duration::ZERO,
                ..Default::default()
            };
            // Silence the master track before stream teardown, then stop all
            // app handles. Dropping the manager synchronously joins the cpal
            // stream worker in the direct backend, so returning from this FFI
            // means the OS audio stream has actually closed.
            engine
                .manager
                .main_track()
                .set_volume(kira::Decibels::SILENCE, immediate);
            for sound in engine.sounds.values_mut() {
                sound.handle.stop(immediate);
            }
            drop(engine);
        }
        0
    })
}

/// # Safety
/// `data_ptr` must point to `data_len` readable bytes (or be null, which
/// returns -1).
#[no_mangle]
pub unsafe extern "C" fn dd_audio_load_buffer(
    data_ptr: *const u8,
    data_len: usize,
    format: c_int,
) -> c_int {
    ffi(|| {
        if data_ptr.is_null() || data_len == 0 {
            return -1;
        }

        // Copy and decode BEFORE touching the process-global mutex. Decode is
        // unbounded (and malformed input can panic); neither cost nor panic
        // may poison/block close-time audio destruction.
        let data = unsafe { std::slice::from_raw_parts(data_ptr, data_len) }.to_vec();
        let decoded = match source::decode_buffer(&data, format) {
            Some(d) => d,
            None => return -1,
        };

        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::insert_buffer(state, decoded)
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_unload_buffer(buffer_id: c_int) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        state.buffers.remove(&(buffer_id as u32));
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_play(buffer_id: c_int, loop_sound: c_int, volume: c_float) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::play(state, buffer_id, loop_sound, volume)
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_stop(sound_id: c_int) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::stop(state, sound_id);
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_pause(sound_id: c_int) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::pause(state, sound_id);
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_resume(sound_id: c_int) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::resume(state, sound_id);
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_set_volume(sound_id: c_int, volume: c_float) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::set_volume(state, sound_id, volume);
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_set_playback_rate(sound_id: c_int, rate: c_double) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::set_playback_rate(state, sound_id, rate);
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_set_panning(sound_id: c_int, pan: c_float) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::set_panning(state, sound_id, pan);
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_set_master_volume(volume: c_float) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        mixer::set_master_volume(state, volume);
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_update() -> c_int {
    ffi(|| 0)
}

#[no_mangle]
pub extern "C" fn dd_audio_is_playing(sound_id: c_int) -> c_int {
    ffi(|| {
        let state = lock_audio_state();
        let state = match state.as_ref() {
            Some(s) => s,
            None => return -1,
        };
        if source::is_playing(state, sound_id) {
            1
        } else {
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_play_on_channel(
    buffer_id: c_int,
    channel: c_int,
    loop_sound: c_int,
    volume: c_float,
) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::play_on_channel(state, buffer_id, channel, loop_sound, volume)
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_set_sound_channel(sound_id: c_int, channel: c_int) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        if source::set_sound_channel(state, sound_id, channel) {
            0
        } else {
            -1
        }
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_seek(sound_id: c_int, position: c_double) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        source::seek(state, sound_id, position);
        0
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_set_channel_volume(channel: c_int, volume: c_float) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        mixer::set_channel_volume(state, channel, volume);
        0
    })
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn dd_audio_add_effect(
    channel: c_int,
    kind: c_int,
    p1: c_double,
    p2: c_double,
    p3: c_double,
    p4: c_double,
    wet: c_float,
    dry: c_float,
) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        mixer::add_effect(
            state,
            channel,
            EffectSpec {
                kind,
                p1,
                p2,
                p3,
                p4,
                wet,
                dry,
            },
        )
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_remove_effect(channel: c_int, effect_id: c_int) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        if mixer::remove_effect(state, channel, effect_id) {
            0
        } else {
            -1
        }
    })
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "C" fn dd_audio_update_effect(
    channel: c_int,
    effect_id: c_int,
    kind: c_int,
    p1: c_double,
    p2: c_double,
    p3: c_double,
    p4: c_double,
    wet: c_float,
    dry: c_float,
) -> c_int {
    ffi(|| {
        let mut state = lock_audio_state();
        let state = match state.as_mut() {
            Some(s) => s,
            None => return -1,
        };
        if mixer::update_effect(
            state,
            channel,
            effect_id,
            EffectSpec {
                kind,
                p1,
                p2,
                p3,
                p4,
                wet,
                dry,
            },
        ) {
            0
        } else {
            -1
        }
    })
}

#[no_mangle]
pub extern "C" fn dd_audio_get_position(sound_id: c_int) -> c_double {
    ffi_double(|| {
        let state = lock_audio_state();
        let state = match state.as_ref() {
            Some(s) => s,
            None => return -1.0,
        };
        source::position(state, sound_id)
    })
}

/// ABI version — bump whenever this cdylib's exported symbol surface or wire
/// layout changes in a way the JS FFI layer cannot safely consume. The JS side
/// binds `dd_abi_version` before the full spec so stale fetched/dev artifacts
/// fail loudly instead of missing symbols or corrupting calls.
pub const DD_AUDIO_ABI_VERSION: u32 = 2;

/// ABI handshake export — this symbol's name must never change.
#[no_mangle]
pub extern "C" fn dd_abi_version() -> u32 {
    DD_AUDIO_ABI_VERSION
}
