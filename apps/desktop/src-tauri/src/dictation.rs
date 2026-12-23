//! The dictation session controller (PRD §5.2):
//!
//! hotkey → snapshot target → capture microphone → VAD trim → local
//! whisper → deterministic pipeline → history save → safe insertion,
//! with the floating overlay showing every state transition.
//!
//! The controller runs on a background thread; the UI only ever sees
//! `pf://state` events and the final `pf://result` payload.

use std::sync::Arc;

use parking_lot::Mutex;
use prepflow_core::history::Transcript;
use prepflow_core::pipeline::{self, StageConfig};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::audio::RecordingBuffer;
use crate::insertion::{self, InsertOutcome, TargetSnapshot};
use crate::state::{AppState, WidgetState};

/// A live dictation session. `SessionInner` is owned by the worker thread
/// once started; `Session` is the shared handle.
pub struct Session {
    pub inner: Arc<Mutex<SessionInner>>,
}

pub struct SessionInner {
    pub status: SessionStatus,
    pub target: Option<TargetSnapshot>,
    pub buffer: Arc<Mutex<RecordingBuffer>>,
    pub started_at: u128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionStatus {
    Idle,
    Recording,
    Processing,
}

impl Default for Session {
    fn default() -> Self {
        Self::new()
    }
}

impl Session {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(SessionInner {
                status: SessionStatus::Idle,
                target: None,
                buffer: Arc::new(Mutex::new(RecordingBuffer::default())),
                started_at: 0,
            })),
        }
    }
}

/// Global hotkey / tray toggle: start when idle, stop-and-process when
/// recording.
pub fn toggle(app: &AppHandle) {
    // copy the status out so no lock guard is held across the call
    let status = app.state::<Mutex<Session>>().lock().inner.lock().status;
    match status {
        SessionStatus::Recording => stop(app),
        SessionStatus::Idle | SessionStatus::Processing => start(app),
    }
}

/// Starts a recording: snapshots the insertion target, resets the capture
/// buffer and opens the microphone.
pub fn start(app: &AppHandle) {
    // selected input device (empty string = system default), read before
    // the audio block below
    let selected_device = {
        let state = app.state::<AppState>();
        let dev = state.settings.read().audio_input_device.clone();
        dev
    };
    {
        let session_handle = app.state::<Mutex<Session>>();
        let session = session_handle.lock();
        let mut inner = session.inner.lock();
        if inner.status != SessionStatus::Idle {
            return; // already running
        }
        // INS-001: snapshot the target BEFORE the overlay takes focus
        inner.target = insertion::snapshot_target();
        inner.buffer.lock().samples.clear();
        inner.buffer.lock().peak = 0.0;
        inner.started_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        inner.status = SessionStatus::Recording;
    }

    #[cfg(feature = "audio")]
    {
        let buffer = {
            let session_handle = app.state::<Mutex<Session>>();
            let session = session_handle.lock();
            let inner = session.inner.lock();
            inner.buffer.clone()
        };
        // selected input device (empty string = system default)
        match crate::audio::capture::Recorder::start(
            buffer,
            None,
            if selected_device.is_empty() { None } else { Some(selected_device.clone()) },
        ) {
            Ok(rec) => {
                // keep the recorder alive for the session lifetime
                *app.state::<Mutex<Option<crate::audio::capture::Recorder>>>()
                    .lock() = Some(rec);
                crate::state::emit_state(app, WidgetState::Recording, Some("listening".into()));
            }
            Err(e) => {
                // AUD-005: permission or device failures surface clearly,
                // never as a silent no-op
                app.state::<Mutex<Session>>().lock().inner.lock().status = SessionStatus::Idle;
                crate::state::emit_state(
                    app,
                    WidgetState::Permission,
                    Some(format!("microphone unavailable: {e}")),
                );
            }
        }
    }

    #[cfg(not(feature = "audio"))]
    {
        let _ = &selected_device; // device selection needs the audio feature
        app.state::<Mutex<Session>>().lock().inner.lock().status = SessionStatus::Idle;
        crate::state::emit_state(
            app,
            WidgetState::Error,
            Some("This build was compiled without audio capture (feature \"audio\").".into()),
        );
    }
}

/// Stops the microphone and processes the captured audio end to end.
pub fn stop(app: &AppHandle) {
    #[cfg(feature = "audio")]
    {
        let recorder_slot = app.state::<Mutex<Option<crate::audio::capture::Recorder>>>();
        let mut rec_opt = recorder_slot.lock().take();
        if let Some(rec) = rec_opt.as_mut() {
            rec.stop();
        }
    }

    let state = app.state::<AppState>();
    let (samples, sample_rate, target, started_at) = {
        let session_handle = app.state::<Mutex<Session>>();
        let session = session_handle.lock();
        let mut inner = session.inner.lock();
        if inner.status != SessionStatus::Recording {
            return;
        }
        inner.status = SessionStatus::Processing;
        let buf = inner.buffer.lock();
        (
            buf.samples.clone(),
            buf.sample_rate,
            inner.target.clone(),
            inner.started_at,
        )
    };
    drop(state);

    crate::state::emit_state(
        app,
        WidgetState::Processing,
        Some("transcribing locally".into()),
    );

    // ---- run the whole flow on a worker thread; the UI stays reactive ----
    let app = app.clone();
    std::thread::spawn(move || {
        let result = process(app.clone(), samples, sample_rate, target, started_at);
        match result {
            Ok(_) => {}
            Err(e) => {
                // never leave the session stuck in "Processing": a failed
                // pipeline must return the app to idle so the next hotkey works
                *app.state::<Mutex<Session>>().lock().inner.lock() = SessionInner {
                    status: SessionStatus::Idle,
                    ..Default::default()
                };
                crate::state::emit_state(&app, WidgetState::Error, Some(e));
            }
        }
    });
}

/// Cancels: discards the recording without processing or inserting.
pub fn cancel(app: &AppHandle) {
    #[cfg(feature = "audio")]
    {
        let recorder_slot = app.state::<Mutex<Option<crate::audio::capture::Recorder>>>();
        let mut rec_opt = recorder_slot.lock().take();
        if let Some(rec) = rec_opt.as_mut() {
            rec.stop();
        }
    }
    let session_handle = app.state::<Mutex<Session>>();
    let session = session_handle.lock();
    let mut inner = session.inner.lock();
    inner.status = SessionStatus::Idle;
    inner.buffer.lock().samples.clear();
    drop(inner);
    drop(session);
    crate::state::emit_state(
        app,
        WidgetState::Cancelled,
        Some("nothing was inserted".into()),
    );
}

fn process(
    app: AppHandle,
    samples: Vec<f32>,
    sample_rate: u32,
    target: Option<TargetSnapshot>,
    started_at: u128,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let settings = state.settings.read().clone();

    // resample to whisper's native 16 kHz + VAD trim; pure silence is
    // reported as an empty recording (ASR-004)
    let speech = crate::audio::to_16k_speech(&samples, sample_rate);
    if speech.is_empty() || speech.len() < 16_000 / 4 {
        *app.state::<Mutex<Session>>().lock().inner.lock() = SessionInner {
            status: SessionStatus::Idle,
            ..Default::default()
        };
        crate::state::emit_state(&app, WidgetState::Error, Some("nothing was said".into()));
        return Ok(());
    }

    // local ASR — the recognizer runs in the user's selected language
    let model_path = state
        .data_dir
        .join("models")
        .join(format!("{}.bin", settings.active_model));
    let asr_opts = crate::asr::AsrOptions {
        language: settings.language.clone(),
        ..Default::default()
    };
    let raw = crate::asr::build_engine(&model_path, &settings.language)
        .and_then(|mut engine| engine.transcribe(&speech, &asr_opts))
        .map_err(|e| format!("ASR failed: {e}"))?;

    // deterministic cleanup with the user's vocabulary
    let rules = state
        .store
        .lock()
        .list_vocab()
        .map_err(|e| format!("vocabulary load failed: {e}"))?;
    let cfg = StageConfig {
        whitespace: settings.cleanup.whitespace,
        duplicates: settings.cleanup.duplicates,
        punctuation: settings.cleanup.punctuation,
        capitalization: settings.cleanup.capitalization,
        vocabulary: settings.cleanup.vocabulary,
    };
    let result = pipeline::run(&raw, &cfg, &rules);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    // history (HIS-001) — always before insertion so nothing is ever lost
    let mut transcript_id = None;
    if settings.history_enabled {
        let t = Transcript {
            id: 0,
            original_text: result.original.clone(),
            cleaned_text: result.final_text.clone(),
            refined_text: None,
            language: settings.language.clone(),
            model_id: settings.active_model.clone(),
            engine_id: "local-whisper".into(),
            duration_ms: (now_ms as i128 - started_at as i128).max(0) as i64,
            word_count: pipeline::word_count(&result.final_text) as i64,
            created_at: now_ms,
            updated_at: now_ms,
        };
        transcript_id = state
            .store
            .lock()
            .insert_transcript(&t)
            .map_err(|e| format!("history save failed: {e}"))
            .ok();
    }

    // safe insertion (INS-002..004)
    let mut inserted = false;
    if settings.auto_insert {
        if let Some(snap) = &target {
            if insertion::target_still_active(snap) {
                crate::state::emit_state(&app, WidgetState::Inserting, None);
                if let InsertOutcome::Inserted = insertion::type_text(&result.final_text) {
                    inserted = true;
                }
            }
        }
    }
    if settings.auto_insert && !inserted {
        // INS-004/005: keep the text for review — never paste blindly
        crate::state::emit_state(
            &app,
            WidgetState::Success,
            Some("kept for review — target changed".into()),
        );
    } else if inserted {
        crate::state::emit_state(&app, WidgetState::Success, Some("inserted".into()));
    } else {
        crate::state::emit_state(&app, WidgetState::Success, Some("ready to copy".into()));
    }

    // final payload for the main window UI
    let _ = app.emit(
        "pf://result",
        json!({
            "transcript_id": transcript_id,
            "original": result.original,
            "final": result.final_text,
            "steps": result.steps,
            "inserted": inserted,
        }),
    );

    *app.state::<Mutex<Session>>().lock().inner.lock() = SessionInner {
        status: SessionStatus::Idle,
        ..Default::default()
    };
    Ok(())
}

impl Default for SessionInner {
    fn default() -> Self {
        Self {
            status: SessionStatus::Idle,
            target: None,
            buffer: Arc::new(Mutex::new(RecordingBuffer::default())),
            started_at: 0,
        }
    }
}
