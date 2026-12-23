//! Microphone capture (feature "audio") — cpal input stream into a shared
//! buffer. VAD trimming and resampling live in prepflow-core (`audio`
//! module) where they are unit-tested headlessly. Silero VAD (model
//! `silero-vad` in the catalog) is the planned upgrade for the energy
//! gate (AUD-002..004).

pub use prepflow_core::audio::{energy_vad, resample_linear, to_16k_speech, TARGET_SAMPLE_RATE};

/// Recorded audio: mono f32 samples at the device rate. Resampling to
/// 16 kHz happens once, after capture stops, via `to_16k_speech`.
#[derive(Default)]
pub struct RecordingBuffer {
    pub samples: Vec<f32>,
    pub sample_rate: u32,
    pub peak: f32,
}

/// Names of the host's microphone input devices, for the settings picker.
#[cfg(feature = "audio")]
pub fn list_input_devices() -> Result<Vec<String>, String> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let host = cpal::default_host();
    let devices = host.input_devices().map_err(|e| e.to_string())?;
    Ok(devices.filter_map(|d| d.name().ok()).collect())
}

#[cfg(feature = "audio")]
pub mod capture {
    use super::RecordingBuffer;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{InputCallbackInfo, Stream};
    use parking_lot::Mutex;
    use std::sync::mpsc;
    use std::sync::Arc;

    /// A recording session handle.
    ///
    /// `cpal::Stream` is `!Send`, so the stream NEVER leaves the thread
    /// that created it: `spawn_capture` opens the device on a dedicated
    /// capture thread, which owns the stream for its whole lifetime, and
    /// `Recorder` only holds the `JoinHandle`, the stop channel and the
    /// negotiated sample rate — all `Send` by construction. No
    /// `unsafe impl Send` is required anywhere.
    pub struct Recorder {
        handle: Option<std::thread::JoinHandle<()>>,
        stop: Option<mpsc::Sender<()>>,
        sample_rate: u32,
    }

    impl Drop for Recorder {
        fn drop(&mut self) {
            self.stop();
        }
    }

    /// Capture-thread body, generic over the stream type so the protocol
    /// is unit-testable headlessly (tests substitute a fake stream).
    fn run_capture_thread<S>(
        build: impl FnOnce() -> Result<(S, u32), String>,
        init_tx: mpsc::Sender<Result<u32, String>>,
        stop_rx: mpsc::Receiver<()>,
        stop: impl FnOnce(&mut S),
    ) {
        match build() {
            Ok((mut stream, sample_rate)) => {
                let _ = init_tx.send(Ok(sample_rate));
                // Block until the owner signals stop (or is dropped —
                // dropping the Sender errors recv, which also ends the
                // loop). The stream is paused and dropped HERE, on the
                // thread that owns it.
                let _ = stop_rx.recv();
                stop(&mut stream);
                drop(stream);
            }
            Err(e) => {
                let _ = init_tx.send(Err(e));
            }
        }
    }

    /// Spawns the capture thread and waits for the init handshake.
    /// `build` runs on the new thread; its `(stream, sample_rate)` result
    /// is reported back through the init channel. Returns a Send handle.
    pub fn spawn_capture<S>(
        build: impl FnOnce() -> Result<(S, u32), String> + Send + 'static,
        stop: impl FnOnce(&mut S) + Send + 'static,
    ) -> Result<Recorder, String> {
        let (init_tx, init_rx) = mpsc::channel::<Result<u32, String>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let handle = std::thread::Builder::new()
            .name("prepflow-audio-capture".into())
            .spawn(move || run_capture_thread(build, init_tx, stop_rx, stop))
            .map_err(|e| format!("failed to spawn the capture thread: {e}"))?;
        match init_rx.recv() {
            Ok(Ok(sample_rate)) => Ok(Recorder {
                handle: Some(handle),
                stop: Some(stop_tx),
                sample_rate,
            }),
            Ok(Err(e)) => {
                // the thread is already exiting after the error report;
                // join it so nothing lingers
                let _ = handle.join();
                Err(e)
            }
            Err(_) => {
                let _ = handle.join();
                Err("the capture thread exited before the stream was created".into())
            }
        }
    }

    /// Opens the selected input device and builds the cpal stream that
    /// appends mono f32 frames to the shared buffer. Runs on the capture
    /// thread (the stream must be created and dropped there).
    fn open_stream(
        buffer: Arc<Mutex<RecordingBuffer>>,
        level: Option<Arc<dyn Fn(f32) + Send + Sync>>,
        device_name: Option<String>,
    ) -> Result<(Stream, u32), String> {
        let host = cpal::default_host();
        let device = match device_name {
            Some(name) => host
                .input_devices()
                .map_err(|e| e.to_string())?
                .find(|d| d.name().map(|n| n == name).unwrap_or(false))
                .ok_or_else(|| format!("input device not found: {name}"))?,
            None => host.default_input_device().ok_or("no input device found")?,
        };

        // prefer mono f32; fall back to any f32 config (first channel
        // only is captured downstream)
        let supported = device
            .supported_input_configs()
            .map_err(|e| e.to_string())?
            .find(|c| c.channels() == 1 && c.sample_format() == cpal::SampleFormat::F32)
            .or_else(|| {
                device
                    .supported_input_configs()
                    .ok()
                    .and_then(|mut i| i.find(|c| c.sample_format() == cpal::SampleFormat::F32))
            })
            .ok_or("no f32 input config")?;
        let stream_config: cpal::StreamConfig = supported.with_max_sample_rate().into();
        let channels = stream_config.channels.max(1);
        buffer.lock().sample_rate = stream_config.sample_rate.0;

        let err_fn = |e| eprintln!("audio stream error: {e}");
        let stream = device
            .build_input_stream(
                &stream_config,
                move |data: &[f32], _info: &InputCallbackInfo| {
                    let mut buf = buffer.lock();
                    let peak = data.iter().copied().fold(None::<f32>, |acc, x| {
                        Some(acc.map_or(x.abs(), |m| m.max(x.abs())))
                    });
                    if let Some(p) = peak {
                        buf.peak = buf.peak.max(p);
                        if let Some(ref cb) = level {
                            cb(p.min(1.0));
                        }
                    }
                    if channels == 1 {
                        buf.samples.extend_from_slice(data);
                    } else {
                        buf.samples.extend(data.iter().step_by(channels as usize));
                    }
                },
                err_fn,
                None,
            )
            .map_err(|e| e.to_string())?;
        stream.play().map_err(|e| e.to_string())?;
        Ok((stream, stream_config.sample_rate.0))
    }

    impl Recorder {
        /// Opens an input device on a dedicated capture thread and records
        /// mono f32 frames into the shared buffer until `stop()` (or
        /// drop). The device's default config is used (most robust across
        /// platforms); `to_16k_speech` resamples after capture stops, so
        /// devices without a native 16 kHz mode work too.
        pub fn start(
            buffer: Arc<Mutex<RecordingBuffer>>,
            level: Option<Arc<dyn Fn(f32) + Send + Sync>>,
            device_name: Option<String>,
        ) -> Result<Self, String> {
            spawn_capture(
                move || open_stream(buffer, level, device_name),
                // explicit pause: some backends (ALSA) keep the device
                // busy until the stream is paused, not merely dropped
                |stream| {
                    let _ = stream.pause();
                },
            )
        }

        pub fn sample_rate(&self) -> u32 {
            self.sample_rate
        }

        /// Signals the capture thread to pause and drop the stream, then
        /// waits for it to finish. The captured samples remain in the
        /// buffer. Safe to call more than once.
        pub fn stop(&mut self) {
            if let Some(stop) = self.stop.take() {
                let _ = stop.send(());
            }
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::{AtomicBool, Ordering};

        /// Compile-time proof the handle crosses thread boundaries
        /// WITHOUT any unsafe impl: JoinHandle + mpsc::Sender are Send.
        #[test]
        fn recorder_is_send() {
            fn assert_send<T: Send>() {}
            assert_send::<Recorder>();
        }

        struct FakeStream {
            paused: Arc<AtomicBool>,
            dropped: Arc<AtomicBool>,
        }

        impl Drop for FakeStream {
            fn drop(&mut self) {
                self.dropped.store(true, Ordering::SeqCst);
            }
        }

        #[test]
        fn capture_thread_confines_stream_and_stops_cleanly() {
            let paused = Arc::new(AtomicBool::new(false));
            let dropped = Arc::new(AtomicBool::new(false));
            let (p, d) = (paused.clone(), dropped.clone());
            let mut rec = spawn_capture(
                move || Ok((FakeStream { paused: p, dropped: d }, 48_000)),
                |s| s.paused.store(true, Ordering::SeqCst),
            )
            .expect("capture thread should start");
            assert_eq!(rec.sample_rate(), 48_000);
            assert!(!dropped.load(Ordering::SeqCst), "stream must be alive while recording");
            rec.stop();
            assert!(paused.load(Ordering::SeqCst), "stop must pause the stream first");
            assert!(dropped.load(Ordering::SeqCst), "stream must be dropped on the capture thread");
        }

        #[test]
        fn capture_init_failure_propagates_to_caller() {
            let err = match spawn_capture::<()>(|| Err("no input device found".into()), |_| {}) {
                Err(e) => e,
                Ok(_) => panic!("init error must surface"),
            };
            assert!(err.contains("no input device"));
        }

        #[test]
        fn dropping_recorder_stops_capture_thread() {
            let dropped = Arc::new(AtomicBool::new(false));
            let d = dropped.clone();
            let rec = spawn_capture(
                move || Ok((FakeStream { paused: Arc::new(AtomicBool::new(false)), dropped: d }, 16_000)),
                |_| {},
            )
            .expect("capture thread should start");
            drop(rec); // no explicit stop() — Drop must clean up
            assert!(dropped.load(Ordering::SeqCst), "drop must terminate the capture thread");
        }
    }
}
