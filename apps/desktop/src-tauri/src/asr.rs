//! ASR engine abstraction (ASR-001..005). Every engine implements the same
//! trait so alternatives can be integrated without touching the session
//! controller. The default local engine is whisper.cpp via `whisper-rs`
//! (feature "local-asr"); a simulated engine exists for UI development and
//! for machines without a microphone.

use prepflow_core::error::Result;
use std::path::Path;

#[derive(Clone)]
pub struct AsrOptions {
    pub language: String,
    /// Optional progress sink, called with 0..=100 while loading/decoding.
    #[allow(dead_code)]
    pub progress: Option<std::sync::Arc<dyn Fn(u8) + Send + Sync>>,
}

impl std::fmt::Debug for AsrOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // the progress callback is not Debug; the language is what matters
        f.debug_struct("AsrOptions").field("language", &self.language).finish_non_exhaustive()
    }
}

impl Default for AsrOptions {
    fn default() -> Self {
        Self {
            language: "en".into(),
            progress: None,
        }
    }
}

pub trait AsrEngine: Send {
    /// Human-readable name for logs and the UI.
    fn name(&self) -> &'static str;
    /// True when the engine runs entirely on this device.
    fn is_local(&self) -> bool;
    /// Transcribes 16 kHz mono f32 samples into raw recognizer text.
    fn transcribe(&mut self, samples: &[f32], opts: &AsrOptions) -> Result<String>;
}

/* ---------------------------------------------------------------------- */
/* Local whisper.cpp engine                                                */
/* ---------------------------------------------------------------------- */

#[cfg(feature = "local-asr")]
pub mod whisper {
    use super::{AsrEngine, AsrOptions};
    use prepflow_core::error::{CoreError, Result};
    use std::path::Path;
    use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

    pub struct WhisperEngine {
        ctx: WhisperContext,
    }

    impl WhisperEngine {
        /// Loads a quantized ggml model from `model_path`.
        pub fn load(model_path: &Path) -> Result<Self> {
            let ctx = WhisperContext::new_with_params(
                model_path.to_str().unwrap_or_default(),
                WhisperContextParameters::default(),
            )
            .map_err(|e| CoreError::Invalid(format!("whisper load failed: {e}")))?;
            Ok(Self { ctx })
        }
    }

    impl AsrEngine for WhisperEngine {
        fn name(&self) -> &'static str {
            "whisper.cpp (local)"
        }

        fn is_local(&self) -> bool {
            true
        }

        fn transcribe(&mut self, samples: &[f32], opts: &AsrOptions) -> Result<String> {
            let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
            // whisper.cpp takes two-letter ("en") or full ("auto") language codes
            let lang = opts.language.split('-').next().unwrap_or("en").to_string();
            params.set_language(Some(&lang));
            params.set_print_progress(false);
            params.set_print_special(false);
            params.set_print_realtime(false);

            let mut state = self
                .ctx
                .create_state()
                .map_err(|e| CoreError::Invalid(format!("whisper state: {e}")))?;
            state
                .full(params, samples)
                .map_err(|e| CoreError::Invalid(format!("whisper inference: {e}")))?;

            let n = state
                .full_n_segments()
                .map_err(|e| CoreError::Invalid(format!("whisper segments: {e}")))?;
            let mut text = String::new();
            for i in 0..n {
                let seg = state
                    .full_get_segment_text(i)
                    .map_err(|e| CoreError::Invalid(format!("whisper segment: {e}")))?;
                text.push_str(&seg);
            }
            Ok(text.trim().to_string())
        }
    }
}

/* ---------------------------------------------------------------------- */
/* Simulated engine — UI development / QA without a microphone             */
/* ---------------------------------------------------------------------- */

pub struct SimEngine {
    pub canned_text: String,
}

impl AsrEngine for SimEngine {
    fn name(&self) -> &'static str {
        "Simulated engine (test)"
    }
    fn is_local(&self) -> bool {
        true
    }
    fn transcribe(&mut self, _samples: &[f32], _opts: &AsrOptions) -> Result<String> {
        Ok(self.canned_text.clone())
    }
}

/// Builds the active engine from the model directory + settings.
#[cfg(feature = "local-asr")]
pub fn build_engine(model_path: &Path, _language: &str) -> Result<Box<dyn AsrEngine>> {
    Ok(Box::new(whisper::WhisperEngine::load(model_path)?))
}

#[cfg(not(feature = "local-asr"))]
pub fn build_engine(_model_path: &Path, _language: &str) -> Result<Box<dyn AsrEngine>> {
    Err(prepflow_core::error::CoreError::Invalid(
        "This build was compiled without the local ASR engine (feature \"local-asr\").".into(),
    ))
}

pub fn sim_engine(text: &str) -> Box<dyn AsrEngine> {
    Box::new(SimEngine {
        canned_text: text.to_string(),
    })
}
