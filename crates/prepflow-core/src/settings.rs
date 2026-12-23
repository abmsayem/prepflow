//! User settings — a JSON file in the app data directory (PRD §6.9).
//! Mirrors the browser companion's settings shape so the two tiers feel
//! identical. All keys are optional on disk; defaults are code.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Auto,
    Light,
    Dark,
}

impl Default for Theme {
    fn default() -> Self {
        Theme::Auto
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct CleanupSettings {
    pub whitespace: bool,
    pub duplicates: bool,
    pub punctuation: bool,
    pub capitalization: bool,
    pub vocabulary: bool,
}

impl CleanupSettings {
    pub fn all_on() -> Self {
        Self {
            whitespace: true,
            duplicates: true,
            punctuation: true,
            capitalization: true,
            vocabulary: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Settings {
    #[serde(default)]
    pub theme: Theme,
    /// "auto" or "off" for reduced motion.
    #[serde(default = "default_motion")]
    pub motion: String,
    /// Recognition language, e.g. "en-US".
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default)]
    pub auto_insert: bool,
    #[serde(default = "default_true")]
    pub confirm_ai_send: bool,
    #[serde(default = "default_true")]
    pub history_enabled: bool,
    /// 0 = keep forever; otherwise retention in days.
    #[serde(default)]
    pub retention_days: i64,
    #[serde(default = "CleanupSettings::all_on")]
    pub cleanup: CleanupSettings,
    /// Global hotkey combos, e.g. "CmdOrCtrl+Shift+D".
    #[serde(default = "default_hotkey")]
    pub hotkey_start_stop: String,
    #[serde(default = "default_cancel_key")]
    pub hotkey_cancel: String,
    /// Active ASR model id from the model catalog.
    #[serde(default = "default_model")]
    pub active_model: String,
    /// Preferred microphone input device name ("" = system default).
    #[serde(default)]
    pub audio_input_device: String,
    /// Licensing service base URL ("" = the compiled-in default).
    #[serde(default)]
    pub licensing_api_url: String,
    /// AI provider endpoint (advanced AI subscription feature).
    #[serde(default)]
    pub ai_provider_url: String,
    #[serde(default = "default_true")]
    pub onboarding_done: bool,
    #[serde(default)]
    pub ai_disclosure_accepted: bool,
}

fn default_motion() -> String {
    "auto".into()
}
fn default_language() -> String {
    "en-US".into()
}
fn default_true() -> bool {
    true
}
fn default_hotkey() -> String {
    "CmdOrCtrl+Shift+D".into()
}
fn default_cancel_key() -> String {
    "Escape".into()
}
fn default_model() -> String {
    "whisper-tiny".into()
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            theme: Theme::Auto,
            motion: default_motion(),
            language: default_language(),
            auto_insert: false,
            confirm_ai_send: true,
            history_enabled: true,
            retention_days: 0,
            cleanup: CleanupSettings::all_on(),
            hotkey_start_stop: default_hotkey(),
            hotkey_cancel: default_cancel_key(),
            active_model: default_model(),
            audio_input_device: String::new(),
            licensing_api_url: String::new(),
            ai_provider_url: String::new(),
            onboarding_done: false,
            ai_disclosure_accepted: false,
        }
    }
}

impl Settings {
    pub fn load(path: &Path) -> crate::Result<Self> {
        let raw = std::fs::read_to_string(path)?;
        serde_json::from_str(&raw).map_err(Into::into)
    }

    pub fn save(&self, path: &Path) -> crate::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(self)?;
        std::fs::write(path, json)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_complete() {
        let s = Settings::default();
        assert_eq!(s.language, "en-US");
        assert_eq!(s.hotkey_start_stop, "CmdOrCtrl+Shift+D");
        assert_eq!(s.active_model, "whisper-tiny");
        assert!(s.cleanup.capitalization && s.cleanup.vocabulary);
        assert!(!s.auto_insert);
    }

    #[test]
    fn partial_file_falls_back_to_defaults() {
        // only one key present — the rest must default, not error
        let s: Settings = serde_json::from_str(r#"{ "language": "de-DE" }"#).unwrap();
        assert_eq!(s.language, "de-DE");
        assert_eq!(s.retention_days, 0);
        assert!(s.cleanup.punctuation);
    }

    #[test]
    fn new_device_and_api_fields_default_empty() {
        // older settings files (pre-device-selection) must load unchanged
        let s: Settings = serde_json::from_str(r#"{ "active_model": "whisper-base" }"#).unwrap();
        assert_eq!(s.audio_input_device, "");
        assert_eq!(s.licensing_api_url, "");
        assert_eq!(s.active_model, "whisper-base");
    }

    #[test]
    fn save_and_load_roundtrip() {
        let dir = std::env::temp_dir().join("prepflow-core-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("settings-{}.json", std::process::id()));
        let mut s = Settings::default();
        s.language = "fr-FR".into();
        s.retention_days = 30;
        s.cleanup.vocabulary = false;
        s.save(&path).unwrap();
        let loaded = Settings::load(&path).unwrap();
        assert_eq!(loaded, s);
        std::fs::remove_file(&path).ok();
    }
}
