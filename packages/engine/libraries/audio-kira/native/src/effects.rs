use kira::effect::delay::DelayBuilder;
use kira::effect::distortion::{DistortionBuilder, DistortionKind};
use kira::effect::filter::{FilterBuilder, FilterMode};
use kira::effect::reverb::ReverbBuilder;
use kira::effect::{Effect, EffectBuilder};
use kira::info::Info;
use kira::Frame;
use kira::{Decibels, Mix};
use rtrb::{Consumer, Producer, RingBuffer};
use std::time::Duration;

pub const EFFECT_REVERB: i32 = 0;
pub const EFFECT_LOWPASS: i32 = 1;
pub const EFFECT_HIGHPASS: i32 = 2;
pub const EFFECT_ECHO: i32 = 3;
pub const EFFECT_DISTORTION: i32 = 4;
pub const EFFECT_CHORUS: i32 = 5;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EffectSpec {
    pub kind: i32,
    pub p1: f64,
    pub p2: f64,
    pub p3: f64,
    pub p4: f64,
    pub wet: f32,
    pub dry: f32,
}

fn amp_to_db_f64(amp: f64) -> Decibels {
    if amp <= 0.0 {
        return Decibels::SILENCE;
    }
    Decibels((20.0 * amp.log10()) as f32)
}

/// A chorus effect with a single modulated delay tap. Kira does not ship a
/// chorus effect; keeping it here lets the dynamic chain rebuild it exactly
/// like the built-in effect types.
struct ChorusEffect {
    rate: f64,
    depth: f64,
    buffer: Vec<Frame>,
    write_index: usize,
    phase: f64,
    sample_rate: u32,
}

impl ChorusEffect {
    fn new(rate: f64, depth: f64) -> Self {
        Self {
            rate: rate.max(0.01),
            depth: depth.clamp(0.0, 1.0),
            buffer: Vec::new(),
            write_index: 0,
            phase: 0.0,
            sample_rate: 44_100,
        }
    }
}

impl Effect for ChorusEffect {
    fn init(&mut self, sample_rate: u32, _internal_buffer_size: usize) {
        self.sample_rate = sample_rate;
        // 32ms covers the maximum modulated delay with margin.
        let len = ((sample_rate as f64) * 0.032).ceil().max(2.0) as usize;
        self.buffer = vec![Frame::ZERO; len];
        self.write_index = 0;
    }

    fn on_change_sample_rate(&mut self, sample_rate: u32) {
        self.init(sample_rate, 0);
    }

    fn process(&mut self, input: &mut [Frame], dt: f64, _info: &Info) {
        if self.buffer.len() < 2 {
            return;
        }
        for frame in input.iter_mut() {
            // Triangle-ish modulation through sine: 8-18ms at depth=1.
            let lfo = 0.5 + 0.5 * self.phase.sin();
            let delay_seconds = 0.008 + self.depth * 0.010 * lfo;
            let delay_frames = (delay_seconds * self.sample_rate as f64)
                .clamp(1.0, (self.buffer.len() - 2) as f64);
            let read_position = (self.write_index as f64 + self.buffer.len() as f64 - delay_frames)
                % self.buffer.len() as f64;
            let index0 = read_position.floor() as usize;
            let index1 = (index0 + 1) % self.buffer.len();
            let frac = (read_position - index0 as f64) as f32;
            let a = self.buffer[index0];
            let b = self.buffer[index1];
            let delayed = a + (b - a) * frac;

            self.buffer[self.write_index] = *frame;
            self.write_index = (self.write_index + 1) % self.buffer.len();
            self.phase += 2.0 * std::f64::consts::PI * self.rate * dt;
            if self.phase > 2.0 * std::f64::consts::PI {
                self.phase -= 2.0 * std::f64::consts::PI;
            }
            *frame = delayed;
        }
    }
}

/// Parameters are packed into fixed numeric slots at the FFI boundary:
/// reverb: feedback,damping,stereo_width
/// lowpass/highpass: cutoff,resonance
/// echo: delay_seconds,feedback_linear
/// distortion: drive_0_to_1,threshold
/// chorus: rate_hz,depth_0_to_1
pub fn build_effect(kind: i32, p1: f64, p2: f64, p3: f64, _p4: f64) -> Option<Box<dyn Effect>> {
    match kind {
        EFFECT_REVERB => Some(
            ReverbBuilder::new()
                .feedback(p1.clamp(0.0, 1.0))
                .damping(p2.clamp(0.0, 1.0))
                .stereo_width(p3.clamp(0.0, 1.0))
                .mix(Mix::WET)
                .build()
                .0,
        ),
        EFFECT_LOWPASS => Some(
            FilterBuilder::new()
                .mode(FilterMode::LowPass)
                .cutoff(p1.max(1.0))
                .resonance(p2.clamp(0.0, 1.0))
                .mix(Mix::WET)
                .build()
                .0,
        ),
        EFFECT_HIGHPASS => Some(
            FilterBuilder::new()
                .mode(FilterMode::HighPass)
                .cutoff(p1.max(1.0))
                .resonance(p2.clamp(0.0, 1.0))
                .mix(Mix::WET)
                .build()
                .0,
        ),
        EFFECT_ECHO => Some(
            DelayBuilder::new()
                .delay_time(Duration::from_secs_f64(p1.max(0.001)))
                .feedback(amp_to_db_f64(p2.clamp(0.0, 1.0)))
                .mix(Mix::WET)
                .build()
                .0,
        ),
        EFFECT_DISTORTION => {
            // The public parameter is an intensity-ish 0..1 drive. Map it to
            // 0..24dB; threshold selects hard clipping when it is high and a
            // softer curve otherwise.
            let drive_db = Decibels((p1.clamp(0.0, 1.0) * 24.0) as f32);
            let kind = if p2 >= 0.5 {
                DistortionKind::HardClip
            } else {
                DistortionKind::SoftClip
            };
            Some(
                DistortionBuilder::new()
                    .kind(kind)
                    .drive(drive_db)
                    .mix(Mix::WET)
                    .build()
                    .0,
            )
        }
        EFFECT_CHORUS => Some(Box::new(ChorusEffect::new(p1, p2))),
        _ => None,
    }
}

struct ChainNode {
    id: u32,
    effect: Box<dyn Effect>,
    wet: f32,
    dry: f32,
    temp: Vec<Frame>,
}

enum ChainCommand {
    Add {
        id: u32,
        effect: Box<dyn Effect>,
        wet: f32,
        dry: f32,
    },
    Replace {
        id: u32,
        effect: Box<dyn Effect>,
        wet: f32,
        dry: f32,
    },
    SetWetDry {
        id: u32,
        wet: f32,
        dry: f32,
    },
    Remove {
        id: u32,
    },
}

pub struct DynamicChainHandle {
    producer: Producer<ChainCommand>,
}

impl DynamicChainHandle {
    fn send(&mut self, command: ChainCommand) -> bool {
        self.producer.push(command).is_ok()
    }

    pub fn add(&mut self, id: u32, effect: Box<dyn Effect>, wet: f32, dry: f32) -> bool {
        self.send(ChainCommand::Add {
            id,
            effect,
            wet,
            dry,
        })
    }

    pub fn replace(&mut self, id: u32, effect: Box<dyn Effect>, wet: f32, dry: f32) -> bool {
        self.send(ChainCommand::Replace {
            id,
            effect,
            wet,
            dry,
        })
    }

    pub fn set_wet_dry(&mut self, id: u32, wet: f32, dry: f32) -> bool {
        self.send(ChainCommand::SetWetDry { id, wet, dry })
    }

    pub fn remove(&mut self, id: u32) -> bool {
        self.send(ChainCommand::Remove { id })
    }
}

pub struct DynamicChainBuilder;

impl DynamicChainBuilder {
    pub fn new() -> Self {
        Self
    }
}

impl EffectBuilder for DynamicChainBuilder {
    type Handle = DynamicChainHandle;

    fn build(self) -> (Box<dyn Effect>, Self::Handle) {
        let (producer, consumer) = RingBuffer::new(64);
        (
            Box::new(DynamicChainEffect {
                consumer,
                nodes: Vec::new(),
                sample_rate: 44_100,
                internal_buffer_size: 0,
            }),
            DynamicChainHandle { producer },
        )
    }
}

struct DynamicChainEffect {
    consumer: Consumer<ChainCommand>,
    nodes: Vec<ChainNode>,
    sample_rate: u32,
    internal_buffer_size: usize,
}

impl DynamicChainEffect {
    fn init_effect(&self, effect: &mut Box<dyn Effect>) {
        effect.init(self.sample_rate, self.internal_buffer_size);
    }

    fn make_node(&self, id: u32, mut effect: Box<dyn Effect>, wet: f32, dry: f32) -> ChainNode {
        self.init_effect(&mut effect);
        ChainNode {
            id,
            effect,
            wet: wet.max(0.0),
            dry: dry.max(0.0),
            temp: vec![Frame::ZERO; self.internal_buffer_size],
        }
    }

    fn apply(&mut self, command: ChainCommand) {
        match command {
            ChainCommand::Add {
                id,
                effect,
                wet,
                dry,
            } => {
                self.nodes.retain(|node| node.id != id);
                self.nodes.push(self.make_node(id, effect, wet, dry));
            }
            ChainCommand::Replace {
                id,
                effect,
                wet,
                dry,
            } => {
                if let Some(index) = self.nodes.iter().position(|node| node.id == id) {
                    self.nodes[index] = self.make_node(id, effect, wet, dry);
                }
            }
            ChainCommand::SetWetDry { id, wet, dry } => {
                if let Some(node) = self.nodes.iter_mut().find(|node| node.id == id) {
                    node.wet = wet.max(0.0);
                    node.dry = dry.max(0.0);
                }
            }
            ChainCommand::Remove { id } => {
                self.nodes.retain(|node| node.id != id);
            }
        }
    }
}

impl Effect for DynamicChainEffect {
    fn init(&mut self, sample_rate: u32, internal_buffer_size: usize) {
        self.sample_rate = sample_rate;
        self.internal_buffer_size = internal_buffer_size;
        for node in &mut self.nodes {
            node.effect.init(sample_rate, internal_buffer_size);
            node.temp = vec![Frame::ZERO; internal_buffer_size];
        }
    }

    fn on_change_sample_rate(&mut self, sample_rate: u32) {
        self.sample_rate = sample_rate;
        for node in &mut self.nodes {
            node.effect.on_change_sample_rate(sample_rate);
        }
    }

    fn on_start_processing(&mut self) {
        while let Ok(command) = self.consumer.pop() {
            self.apply(command);
        }
        for node in &mut self.nodes {
            node.effect.on_start_processing();
        }
    }

    fn process(&mut self, input: &mut [Frame], dt: f64, info: &Info) {
        for node in &mut self.nodes {
            if node.temp.len() < input.len() {
                node.temp.resize(input.len(), Frame::ZERO);
            }
            node.temp[..input.len()].copy_from_slice(input);
            node.effect.process(&mut node.temp[..input.len()], dt, info);
            let len = input.len();
            for (out, processed) in input.iter_mut().zip(node.temp[..len].iter()) {
                *out = (*out * node.dry) + (*processed * node.wet);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kira::info::MockInfoBuilder;

    struct DoubleEffect;

    impl Effect for DoubleEffect {
        fn process(&mut self, input: &mut [Frame], _dt: f64, _info: &Info) {
            for frame in input {
                *frame = *frame * 2.0;
            }
        }
    }

    fn make_chain() -> (DynamicChainEffect, DynamicChainHandle) {
        let (producer, consumer) = RingBuffer::new(8);
        (
            DynamicChainEffect {
                consumer,
                nodes: Vec::new(),
                sample_rate: 44_100,
                internal_buffer_size: 0,
            },
            DynamicChainHandle { producer },
        )
    }

    fn process_chain(chain: &mut DynamicChainEffect, input: &mut [Frame], sample_rate: u32) {
        chain.init(sample_rate, input.len());
        chain.on_start_processing();
        let info = MockInfoBuilder::new().build();
        chain.process(input, 1.0 / sample_rate as f64, &info);
    }

    #[test]
    fn builds_every_public_effect_kind() {
        for kind in 0..=5 {
            assert!(
                build_effect(kind, 0.5, 0.5, 0.5, 0.0).is_some(),
                "kind {kind}"
            );
        }
        assert!(build_effect(99, 0.0, 0.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn chain_applies_independent_wet_dry_gains() {
        let (mut chain, mut handle) = make_chain();
        assert!(handle.add(7, Box::new(DoubleEffect), 1.0, 0.0));

        let mut input = vec![Frame::from_mono(0.25); 8];
        process_chain(&mut chain, &mut input, 44_100);
        assert!((input[0].left - 0.5).abs() < 1e-6);

        assert!(handle.set_wet_dry(7, 0.0, 1.0));
        let mut input = vec![Frame::from_mono(0.25); 8];
        process_chain(&mut chain, &mut input, 44_100);
        assert!((input[0].left - 0.25).abs() < 1e-6);
    }

    #[test]
    fn remove_disables_an_effect() {
        let (mut chain, mut handle) = make_chain();
        assert!(handle.add(7, Box::new(DoubleEffect), 1.0, 0.0));
        assert!(handle.remove(7));

        let mut input = vec![Frame::from_mono(0.25); 8];
        process_chain(&mut chain, &mut input, 44_100);
        assert!((input[0].left - 0.25).abs() < 1e-6);
    }
}
