//! Direct cpal backend for Kira.
//!
//! Kira 0.12's stock desktop CpalBackend owns a helper thread that re-opens
//! and re-probes the default ALSA PCM every 500 ms. Through pipewire-alsa
//! that is continuous PipeWire node create/destroy churn, and stream
//! shutdown is only observed on the same 500 ms cadence. This backend keeps
//! one cpal stream open, rebuilds it only in response to a stream error, and
//! joins the helper thread during Drop so audio output is actually gone when
//! dd_audio_destroy returns.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{BufferSize, Device, Stream, StreamConfig};
use kira::backend::cpal::Error as CpalBackendError;
use kira::backend::{Backend, Renderer};
use rtrb::{Consumer, Producer, RingBuffer};
use std::ops::{Deref, DerefMut};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Default)]
pub struct DirectCpalBackendSettings {
    pub sample_rate: Option<u32>,
    pub buffer_size: Option<u32>,
}

enum State {
    Empty,
    Uninitialized {
        device: Device,
        config: StreamConfig,
    },
    Initialized {
        control: Sender<ManagerMsg>,
        thread: JoinHandle<()>,
    },
}

pub struct DirectCpalBackend {
    state: State,
    settings: DirectCpalBackendSettings,
}

enum ManagerMsg {
    Shutdown,
    StreamError(cpal::Error),
}

/// Wraps the renderer so dropping a cpal stream closure returns ownership
/// through a one-slot ring. This is the same ownership trick Kira's stock
/// stream manager uses; without it a device rebuild would lose the mixer.
struct SendOnDrop<T> {
    data: Option<T>,
    producer: Producer<T>,
}

impl<T> SendOnDrop<T> {
    fn new(data: T) -> (Self, Consumer<T>) {
        let (producer, consumer) = RingBuffer::new(1);
        (
            Self {
                data: Some(data),
                producer,
            },
            consumer,
        )
    }
}

impl<T> Deref for SendOnDrop<T> {
    type Target = T;
    fn deref(&self) -> &Self::Target {
        self.data.as_ref().unwrap()
    }
}

impl<T> DerefMut for SendOnDrop<T> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.data.as_mut().unwrap()
    }
}

impl<T> Drop for SendOnDrop<T> {
    fn drop(&mut self) {
        if let Some(data) = self.data.take() {
            let _ = self.producer.push(data);
        }
    }
}

struct ActiveStream {
    stream: Stream,
    renderer_consumer: Consumer<Renderer>,
}

fn output_config(
    device: &Device,
    settings: DirectCpalBackendSettings,
) -> Result<StreamConfig, CpalBackendError> {
    let mut config = device.default_output_config()?.config();
    if let Some(rate) = settings
        .sample_rate
        .filter(|r| (8_000..=192_000).contains(r))
    {
        config.sample_rate = rate;
    }
    if let Some(frames) = settings.buffer_size.filter(|b| (64..=16_384).contains(b)) {
        config.buffer_size = BufferSize::Fixed(frames);
    }
    Ok(config)
}

fn default_device_and_config(
    settings: DirectCpalBackendSettings,
) -> Result<(Device, StreamConfig), CpalBackendError> {
    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or(CpalBackendError::NoDefaultOutputDevice)?;
    let config = output_config(&device, settings)?;
    Ok((device, config))
}

fn start_stream(
    renderer: Renderer,
    device: &Device,
    config: StreamConfig,
    messages: Sender<ManagerMsg>,
) -> Result<ActiveStream, Box<(CpalBackendError, Renderer)>> {
    let (mut renderer, mut renderer_consumer) = SendOnDrop::new(renderer);
    let channels = config.channels;
    let stream = match device.build_output_stream(
        config,
        move |data: &mut [f32], _| {
            renderer.on_start_processing();
            renderer.process(data, channels);
        },
        move |error| {
            let _ = messages.send(ManagerMsg::StreamError(error));
        },
        // cpal backends that honor a startup timeout get a bounded one;
        // ALSA currently ignores this, but the value is correct elsewhere.
        Some(Duration::from_secs(2)),
    ) {
        Ok(stream) => stream,
        Err(error) => {
            let renderer = renderer_consumer
                .pop()
                .expect("renderer missing after stream creation failure");
            return Err(Box::new((error.into(), renderer)));
        }
    };
    if let Err(error) = stream.play() {
        drop(stream);
        let renderer = renderer_consumer
            .pop()
            .expect("renderer missing after stream play failure");
        return Err(Box::new((error.into(), renderer)));
    }
    Ok(ActiveStream {
        stream,
        renderer_consumer,
    })
}

fn recover_renderer(active: ActiveStream) -> Renderer {
    let ActiveStream {
        stream,
        mut renderer_consumer,
    } = active;
    drop(stream);
    renderer_consumer
        .pop()
        .expect("renderer missing after stream drop")
}

fn manager_loop(
    mut active: Option<ActiveStream>,
    callback_tx: Sender<ManagerMsg>,
    settings: DirectCpalBackendSettings,
    messages: Receiver<ManagerMsg>,
    mut sample_rate: u32,
) {
    let mut parked_renderer: Option<Renderer> = None;
    let mut retry_at: Option<Instant> = None;
    let mut retry_delay = Duration::from_millis(100);

    loop {
        match messages.recv_timeout(Duration::from_millis(50)) {
            Ok(ManagerMsg::Shutdown) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(ManagerMsg::StreamError(error)) => {
                use cpal::ErrorKind;
                if matches!(
                    error.kind(),
                    ErrorKind::DeviceNotAvailable | ErrorKind::StreamInvalidated
                ) {
                    if let Some(old) = active.take() {
                        parked_renderer = Some(recover_renderer(old));
                        retry_at = Some(Instant::now() + retry_delay);
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
        }

        if retry_at.is_some_and(|at| Instant::now() >= at) {
            if let Some(mut renderer) = parked_renderer.take() {
                // Re-query only after a stream failure. There is deliberately
                // no periodic default-device probe: on Linux that probe opens
                // the ALSA PCM and churns PipeWire nodes. output_config still
                // applies any explicit rate/buffer settings across the new device.
                match default_device_and_config(settings) {
                    Ok((new_device, new_config)) => {
                        if new_config.sample_rate != sample_rate {
                            renderer.on_change_sample_rate(new_config.sample_rate);
                            sample_rate = new_config.sample_rate;
                        }
                        match start_stream(renderer, &new_device, new_config, callback_tx.clone()) {
                            Ok(new_active) => {
                                active = Some(new_active);
                                retry_at = None;
                                retry_delay = Duration::from_millis(100);
                            }
                            Err(err) => {
                                let (_error, renderer) = *err;
                                parked_renderer = Some(renderer);
                                retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
                                retry_at = Some(Instant::now() + retry_delay);
                            }
                        }
                    }
                    Err(_) => {
                        parked_renderer = Some(renderer);
                        retry_delay = (retry_delay * 2).min(Duration::from_secs(5));
                        retry_at = Some(Instant::now() + retry_delay);
                    }
                }
            } else {
                retry_at = None;
            }
        }
    }

    if let Some(active) = active.take() {
        drop(active.stream);
    }
}

impl Backend for DirectCpalBackend {
    type Settings = DirectCpalBackendSettings;
    type Error = CpalBackendError;

    fn setup(
        settings: Self::Settings,
        _internal_buffer_size: usize,
    ) -> Result<(Self, u32), Self::Error> {
        let (device, config) = default_device_and_config(settings)?;
        let sample_rate = config.sample_rate;
        Ok((
            Self {
                state: State::Uninitialized { device, config },
                settings,
            },
            sample_rate,
        ))
    }

    fn start(&mut self, renderer: Renderer) -> Result<(), Self::Error> {
        let state = std::mem::replace(&mut self.state, State::Empty);
        let State::Uninitialized { device, config } = state else {
            panic!("Cannot initialize the backend multiple times")
        };

        let (messages_tx, messages_rx) = channel::<ManagerMsg>();
        let sample_rate = config.sample_rate;
        let active = match start_stream(renderer, &device, config, messages_tx.clone()) {
            Ok(active) => active,
            Err(err) => {
                let (error, _renderer) = *err;
                return Err(error);
            }
        };
        let settings = self.settings;
        let callback_tx = messages_tx.clone();
        let thread = thread::spawn(move || {
            manager_loop(
                Some(active),
                callback_tx,
                settings,
                messages_rx,
                sample_rate,
            );
        });
        self.state = State::Initialized {
            control: messages_tx,
            thread,
        };
        Ok(())
    }
}

impl Drop for DirectCpalBackend {
    fn drop(&mut self) {
        let state = std::mem::replace(&mut self.state, State::Empty);
        if let State::Initialized { control, thread } = state {
            let _ = control.send(ManagerMsg::Shutdown);
            // Joining is intentional: cpal's Stream::drop joins the backend
            // audio worker, so dd_audio_destroy only returns after the PCM
            // and its PipeWire node are actually closed.
            let _ = thread.join();
        }
    }
}
