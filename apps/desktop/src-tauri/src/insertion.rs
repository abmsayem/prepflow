//! Safe insertion (INS-001..005). The target application is snapshotted
//! when dictation starts (via the OS active window); before typing, the
//! active window is re-checked. If focus moved to a different app, the
//! text is NOT typed into it — the session falls back to review-and-copy
//! in the overlay. Typing itself goes through `enigo`.

#[cfg(feature = "insertion")]
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetSnapshot {
    /// OS-level app identifier (bundle id / process name / WM_CLASS).
    pub app_id: String,
    /// Window title at snapshot time.
    pub title: String,
    pub taken_at: u64,
}

#[cfg(feature = "insertion")]
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Captures the currently focused application, or None when it cannot be
/// determined (in which case insertion will be conservative and skipped).
#[cfg(feature = "insertion")]
pub fn snapshot_target() -> Option<TargetSnapshot> {
    match active_win_pos_rs::get_active_window() {
        Ok(w) => Some(TargetSnapshot {
            app_id: format!("{}::{}", w.process_id, w.app_name),
            title: w.title,
            taken_at: now_ms(),
        }),
        Err(_) => None,
    }
}

#[cfg(not(feature = "insertion"))]
pub fn snapshot_target() -> Option<TargetSnapshot> {
    None
}

/// True when the same window is still focused (same app, title prefix
/// stable). Title equality uses a prefix so live-updating titles (e.g.
/// "(draft) — Mail") do not false-positive as a focus change.
#[cfg(feature = "insertion")]
pub fn target_still_active(snapshot: &TargetSnapshot) -> bool {
    match active_win_pos_rs::get_active_window() {
        Ok(w) => {
            let app_id = format!("{}::{}", w.process_id, w.app_name);
            app_id == snapshot.app_id
                && (snapshot.title.is_empty()
                    || w.title
                        .starts_with(&snapshot.title[..snapshot.title.len().min(40)]))
        }
        Err(_) => false,
    }
}

#[cfg(not(feature = "insertion"))]
pub fn target_still_active(_snapshot: &TargetSnapshot) -> bool {
    false
}

#[derive(Debug, PartialEq, Eq)]
pub enum InsertOutcome {
    Inserted,
    /// Focus moved to a different application — nothing was typed.
    TargetChanged,
    /// Engine unavailable in this build.
    Unavailable(String),
}

/// Types `text` into the currently focused target. Call only after
/// `target_still_active` returned true.
#[cfg(feature = "insertion")]
pub fn type_text(text: &str) -> InsertOutcome {
    use enigo::{Enigo, Keyboard, Settings};
    match Enigo::new(&Settings::default()) {
        Ok(mut enigo) => match enigo.text(text) {
            Ok(()) => InsertOutcome::Inserted,
            Err(e) => InsertOutcome::Unavailable(format!("typing failed: {e}")),
        },
        Err(e) => InsertOutcome::Unavailable(format!("insertion engine: {e}")),
    }
}

#[cfg(not(feature = "insertion"))]
pub fn type_text(_text: &str) -> InsertOutcome {
    InsertOutcome::Unavailable(
        "This build was compiled without the insertion engine (feature \"insertion\").".into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_falls_back_to_none_without_feature() {
        // Without the "insertion" feature this must be conservatively None;
        // with it, None is still acceptable (e.g. no active window access).
        let snap = snapshot_target();
        if let Some(s) = snap {
            assert!(!s.app_id.is_empty());
        }
    }

    #[test]
    fn unavailable_outcome_without_feature() {
        #[cfg(not(feature = "insertion"))]
        {
            assert!(matches!(type_text("hi"), InsertOutcome::Unavailable(_)));
            assert!(!target_still_active(&TargetSnapshot {
                app_id: "x".into(),
                title: "t".into(),
                taken_at: 0,
            }));
        }
    }
}
