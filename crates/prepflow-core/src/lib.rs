//! PrepFlow shared core (PRD §17.5 "shared core logic").
//!
//! Everything in this crate is pure local logic with no I/O side effects
//! except the SQLite stores — it is shared by the desktop app and is the
//! reference implementation for the browser companion. The deterministic
//! text pipeline (TXT-001..TXT-007), the vocabulary engine and the
//! entitlement model are unit-tested here against the same fixtures the
//! companion uses.

pub mod audio;
pub mod entitlement;
pub mod error;
pub mod history;
pub mod license;
pub mod models;
pub mod pipeline;
pub mod settings;
pub mod vocab;

pub use error::{CoreError, Result};
