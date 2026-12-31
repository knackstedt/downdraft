use crate::effects::{build_effect, EffectSpec};
use crate::engine::{amp_to_db, AudioEngine};
use kira::Tween;

pub fn set_master_volume(engine: &mut AudioEngine, volume: f32) {
    engine.master_volume = volume as f64;
    engine
        .master_track
        .set_volume(amp_to_db(volume), Tween::default());
}

/// Channel 0 is the master bus; 1..=5 are the child channel buses.
pub fn set_channel_volume(engine: &mut AudioEngine, channel: i32, volume: f32) {
    if channel == 0 {
        set_master_volume(engine, volume);
        return;
    }
    if let Some(track) = engine.channel_tracks.get_mut(&channel) {
        track.set_volume(amp_to_db(volume), Tween::default());
    }
}

pub fn add_effect(engine: &mut AudioEngine, channel: i32, spec: EffectSpec) -> i32 {
    let Some(chain) = engine.effect_chains.get_mut(&channel) else {
        return -1;
    };
    let Some(effect) = build_effect(spec.kind, spec.p1, spec.p2, spec.p3, spec.p4) else {
        return -1;
    };
    let id = engine.next_effect_id;
    if !chain.add(id, effect, spec.wet, spec.dry) {
        return -1;
    }
    engine.next_effect_id += 1;
    engine.effects.insert((channel, id), spec);
    id as i32
}

pub fn remove_effect(engine: &mut AudioEngine, channel: i32, effect_id: i32) -> bool {
    let id = effect_id as u32;
    let Some(chain) = engine.effect_chains.get_mut(&channel) else {
        return false;
    };
    let existed = engine.effects.remove(&(channel, id)).is_some();
    chain.remove(id) && existed
}

pub fn update_effect(
    engine: &mut AudioEngine,
    channel: i32,
    effect_id: i32,
    spec: EffectSpec,
) -> bool {
    let id = effect_id as u32;
    let key = (channel, id);
    let Some(previous) = engine.effects.get(&key).copied() else {
        return false;
    };
    let Some(chain) = engine.effect_chains.get_mut(&channel) else {
        return false;
    };

    let dsp_changed = previous.kind != spec.kind
        || previous.p1 != spec.p1
        || previous.p2 != spec.p2
        || previous.p3 != spec.p3
        || previous.p4 != spec.p4;

    let ok = if dsp_changed {
        match build_effect(spec.kind, spec.p1, spec.p2, spec.p3, spec.p4) {
            Some(effect) => chain.replace(id, effect, spec.wet, spec.dry),
            None => false,
        }
    } else {
        chain.set_wet_dry(id, spec.wet, spec.dry)
    };
    if ok {
        engine.effects.insert(key, spec);
    }
    ok
}
