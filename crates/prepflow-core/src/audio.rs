//! Audio DSP helpers shared by the desktop capture path: an energy-based
//! VAD that trims leading/trailing silence, and a linear resampler to
//! 16 kHz mono — whisper.cpp's native rate. Pure functions, unit-tested.
//!
//! The Silero VAD model (see `models::CATALOG`) is the planned upgrade
//! for the energy gate; keeping this module pure means that swap stays
//! local and testable (AUD-002..004).

pub const TARGET_SAMPLE_RATE: u32 = 16_000;

/// Trims leading/trailing silence with a hysteresis energy gate and
/// returns the samples that contained speech. Blocks shorter than the
/// minimum analysis length are returned unchanged (never a hard
/// failure). Pure silence yields an empty vector — the caller reports
/// "nothing was said".
pub fn energy_vad(samples: &[f32], sample_rate: u32) -> Vec<f32> {
    const WIN_MS: usize = 30; // analysis window
    const ON_THRESHOLD: f32 = 0.015;
    const OFF_THRESHOLD: f32 = 0.008;
    let win = (sample_rate as usize * WIN_MS) / 1000;
    if samples.len() < win * 3 {
        return samples.to_vec();
    }
    let rms = |chunk: &[f32]| -> f32 {
        (chunk.iter().map(|x| x * x).sum::<f32>() / chunk.len() as f32).sqrt()
    };
    let mut start: Option<usize> = None;
    let mut end: Option<usize> = None;
    let mut i = 0;
    let mut speaking = false;
    while i + win <= samples.len() {
        let level = rms(&samples[i..i + win]);
        if !speaking && level >= ON_THRESHOLD {
            speaking = true;
            if start.is_none() {
                start = Some(i);
            }
        } else if speaking && level < OFF_THRESHOLD {
            speaking = false;
            end = Some(i + win);
        }
        i += win;
    }
    if end.is_none() {
        end = Some(samples.len());
    }
    match start {
        Some(s) => samples[s..end.unwrap()].to_vec(),
        None => Vec::new(),
    }
}

/// Linear-interpolation resampler for mono f32 audio. Good enough for
/// speech capture paths where the device does not offer 16 kHz natively;
/// exact when `from == to` (returns a copy).
pub fn resample_linear(samples: &[f32], from: u32, to: u32) -> Vec<f32> {
    if samples.is_empty() || from == to || from == 0 {
        return samples.to_vec();
    }
    let ratio = from as f64 / to as f64;
    let out_len = ((samples.len() as f64) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let i0 = pos.floor() as usize;
        let i1 = (i0 + 1).min(samples.len() - 1);
        let t = (pos - i0 as f64) as f32;
        out.push(samples[i0] * (1.0 - t) + samples[i1] * t);
    }
    out
}

/// Capture-pipeline convenience: resample to 16 kHz then trim silence.
pub fn to_16k_speech(samples: &[f32], from_rate: u32) -> Vec<f32> {
    let resampled = resample_linear(samples, from_rate, TARGET_SAMPLE_RATE);
    energy_vad(&resampled, TARGET_SAMPLE_RATE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(freq: f32, secs: f64, sr: u32, amp: f32) -> Vec<f32> {
        (0..(sr as f64 * secs) as usize)
            .map(|i| ((i as f32 * freq * 2.0 * std::f32::consts::PI) / sr as f32).sin() * amp)
            .collect()
    }

    /// silence–speech–silence is trimmed to the speech region.
    #[test]
    fn energy_vad_trims_silence() {
        let sr: u32 = 16_000;
        let silence = vec![0.0_f32; sr as usize]; // 1 s
        let speech = sine(440.0, 0.5, sr, 0.3);
        let mut samples = silence.clone();
        samples.extend_from_slice(&speech);
        samples.extend_from_slice(&silence);
        let trimmed = energy_vad(&samples, sr);
        assert!(
            trimmed.len() > sr as usize / 2,
            "speech must survive the trim"
        );
        assert!(trimmed.len() < samples.len(), "silence must be trimmed");
    }

    #[test]
    fn energy_vad_keeps_short_blocks() {
        let samples = vec![0.05_f32; 800];
        assert_eq!(energy_vad(&samples, 16_000), samples);
    }

    #[test]
    fn energy_vad_pure_silence_is_empty() {
        assert!(energy_vad(&vec![0.0_f32; 160_000], 16_000).is_empty());
    }

    #[test]
    fn resample_identity() {
        let s = sine(220.0, 0.1, 16_000, 0.2);
        assert_eq!(resample_linear(&s, 16_000, 16_000), s);
    }

    #[test]
    fn resample_downsample_length_and_content() {
        // 48 kHz → 16 kHz must be exactly one third the length
        let s: Vec<f32> = sine(440.0, 1.0, 48_000, 0.5);
        let out = resample_linear(&s, 48_000, 16_000);
        assert_eq!(out.len(), 16_000);
        // a pure tone stays a tone: every output sample is within amp bounds
        assert!(out.iter().all(|x| x.abs() <= 0.51));
        // and non-trivial
        assert!(out.iter().any(|x| x.abs() > 0.4));
    }

    #[test]
    fn resample_upsample_grows() {
        let s: Vec<f32> = sine(330.0, 0.5, 16_000, 0.4);
        let out = resample_linear(&s, 16_000, 48_000);
        assert_eq!(out.len(), 24_000);
    }

    #[test]
    fn to_16k_speech_pipeline() {
        // 22.05 kHz source with silence around speech
        let sr: u32 = 22_050;
        let mut samples = vec![0.0_f32; sr as usize]; // 1 s silence
        samples.extend(sine(440.0, 1.0, sr, 0.3));
        samples.extend(vec![0.0_f32; sr as usize]);
        let speech = to_16k_speech(&samples, sr);
        assert!(!speech.is_empty());
        assert!(speech.len() < 32_000); // trimmed + resampled to ~1 s
    }

    #[test]
    fn empty_input_is_safe() {
        assert!(resample_linear(&[], 48_000, 16_000).is_empty());
        assert!(to_16k_speech(&[], 44_100).is_empty());
    }
}
