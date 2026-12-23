//! PrepFlow desktop app (PRD §5, §6). System-wide private voice dictation:
//! global shortcut → microphone → local whisper → deterministic cleanup →
//! safe insertion into the focused application. A floating overlay shows
//! every state; a management window handles settings, history, vocabulary,
//! models and licensing.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    prepflow_desktop::run();
}
