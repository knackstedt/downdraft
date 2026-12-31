use crate::direct_backend::{DirectCpalBackend, DirectCpalBackendSettings};
use crate::effects::DynamicChainBuilder;
use crate::effects::{DynamicChainHandle, EffectSpec};
use kira::sound::static_sound::{StaticSoundData, StaticSoundHandle};
use kira::track::{TrackBuilder, TrackHandle};
use kira::{AudioManager, AudioManagerSettings, Decibels};
use std::collections::HashMap;

/// The FFI volume contract is a linear amplitude multiplier (1.0 = unity).
/// kira 0.10+ measures volume in decibels — convert here so callers keep
/// the amplitude semantics.
pub fn amp_to_db(amp: f32) -> Decibels {
    if amp <= 0.0 {
        return Decibels::SILENCE;
    }
    Decibels(20.0 * amp.log10())
}

pub struct SoundEntry {
    pub handle: StaticSoundHandle,
    pub buffer_id: u32,
    pub channel: i32,
    pub loop_sound: bool,
    pub volume: f32,
    pub playback_rate: f64,
    pub panning: f32,
}

pub struct AudioEngine {
    pub manager: AudioManager<DirectCpalBackend>,
    /// Bus structure: main -> master bus -> sfx/music/voice/ambient/ui buses.
    /// Sounds explicitly assigned to channel 0 ("master") play directly on the
    /// master bus; channel 0 effects therefore affect every downstream bus.
    pub master_track: TrackHandle,
    pub channel_tracks: HashMap<i32, TrackHandle>,
    pub effect_chains: HashMap<i32, DynamicChainHandle>,
    pub effects: HashMap<(i32, u32), EffectSpec>,
    pub sounds: HashMap<u32, SoundEntry>,
    pub buffers: HashMap<u32, StaticSoundData>,
    pub next_buffer_id: u32,
    pub next_sound_id: u32,
    pub next_effect_id: u32,
    pub master_volume: f64,
}

impl AudioEngine {
    pub fn new(sample_rate: u32, buffer_size: u32) -> Result<Self, Box<dyn std::error::Error>> {
        let manager = AudioManager::<DirectCpalBackend>::new(AudioManagerSettings {
            backend_settings: DirectCpalBackendSettings {
                sample_rate: (sample_rate > 0).then_some(sample_rate),
                buffer_size: (buffer_size > 0).then_some(buffer_size),
            },
            ..Default::default()
        })?;
        let mut manager = manager;

        let mut master_builder = TrackBuilder::new();
        let master_chain = master_builder.add_effect(DynamicChainBuilder::new());
        let mut master_track = manager.add_sub_track(master_builder)?;

        let mut channel_tracks = HashMap::new();
        let mut effect_chains = HashMap::new();
        effect_chains.insert(0, master_chain);
        for channel in 1..=5 {
            let mut builder = TrackBuilder::new();
            let chain = builder.add_effect(DynamicChainBuilder::new());
            let track = master_track.add_sub_track(builder)?;
            channel_tracks.insert(channel, track);
            effect_chains.insert(channel, chain);
        }

        Ok(Self {
            manager,
            master_track,
            channel_tracks,
            effect_chains,
            effects: HashMap::new(),
            sounds: HashMap::new(),
            buffers: HashMap::new(),
            next_buffer_id: 1,
            next_sound_id: 1,
            next_effect_id: 1,
            master_volume: 1.0,
        })
    }
}
