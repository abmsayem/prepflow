//! Shared application state: core store, settings, device id, dictation
//! controller handle, hotkey bookkeeping.

use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::{Mutex, RwLock};
use prepflow_core::{history::Store, settings::Settings};
use tauri::{AppHandle, Emitter, Manager};

/// Widget / overlay states (UX-001..008; PRD §6.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WidgetState {
    Idle,
    Recording,
    Processing,
    Refining,
    Inserting,
    Success,
    Error,
    Cancelled,
    Permission,
}

impl WidgetState {
    pub fn as_str(&self) -> &'static str {
        match self {
            WidgetState::Idle => "idle",
            WidgetState::Recording => "recording",
            WidgetState::Processing => "processing",
            WidgetState::Refining => "refining",
            WidgetState::Inserting => "inserting",
            WidgetState::Success => "success",
            WidgetState::Error => "error",
            WidgetState::Cancelled => "cancelled",
            WidgetState::Permission => "permission",
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub store: Arc<Mutex<Store>>,
    pub settings: Arc<RwLock<Settings>>,
    pub settings_path: PathBuf,
    pub data_dir: PathBuf,
    pub device_id: String,
    /// Hotkey currently registered (Tauri Shortcut string form). Arc so
    /// `AppState` stays `Clone` (the command layer clones it into async
    /// tasks).
    pub registered_hotkey: Arc<Mutex<Option<String>>>,
}

impl AppState {
    pub fn init(app: &AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        let data_dir = app.path().app_data_dir()?;
        std::fs::create_dir_all(&data_dir)?;
        std::fs::create_dir_all(data_dir.join("models"))?;

        // SQLite store with the prepflow-core schema
        let db_path = data_dir.join("prepflow.sqlite3");
        let store = Store::open(db_path.to_str().expect("utf-8 app data path"))?;
        seed_example_vocabulary(&store)?;

        // Settings (create with defaults on first run)
        let settings_path = data_dir.join("settings.json");
        let settings = if settings_path.exists() {
            Settings::load(&settings_path)?
        } else {
            let s = Settings::default();
            s.save(&settings_path)?;
            s
        };

        // Stable device id for licensing seat management
        let device_file = data_dir.join("device-id");
        let device_id = if device_file.exists() {
            std::fs::read_to_string(&device_file)?.trim().to_string()
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            std::fs::write(&device_file, &id)?;
            id
        };

        Ok(Self {
            store: Arc::new(Mutex::new(store)),
            settings: Arc::new(RwLock::new(settings)),
            settings_path,
            data_dir,
            device_id,
            registered_hotkey: Arc::new(Mutex::new(None)),
        })
    }

    pub fn save_settings(&self) -> Result<(), prepflow_core::CoreError> {
        self.settings.read().save(&self.settings_path)
    }
}

/// Inserts the example vocabulary rules once, on first run. They are
/// ordinary user rules — visible in the UI and deletable.
fn seed_example_vocabulary(store: &Store) -> Result<(), prepflow_core::CoreError> {
    use prepflow_core::vocab::{MatchMode, Rule};
    if store.count_vocab()? > 0 {
        return Ok(());
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    for (term, replacement, category) in [
        ("prepflow", "PrepFlow", "Product"),
        ("kubernetes", "Kubernetes", "Technical"),
        ("vs code", "VS Code", "Technical"),
        ("javascript", "JavaScript", "Technical"),
        ("qbr", "QBR", "Abbreviation"),
        ("dr martinez", "Dr. Martinez", "People"),
    ] {
        store.upsert_vocab(
            &Rule {
                id: None,
                term: term.into(),
                replacement: replacement.into(),
                category: category.into(),
                pronunciation: String::new(),
                match_mode: if term == "qbr" {
                    MatchMode::Exact
                } else {
                    MatchMode::Ci
                },
                created_at: now,
                updated_at: now,
            },
            now,
        )?;
    }
    Ok(())
}

/// Registers (or re-registers) the start/stop hotkey from settings.
pub fn register_hotkey(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    use std::str::FromStr;
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
    let state = app.state::<AppState>();
    let combo = state.settings.read().hotkey_start_stop.clone();
    let gs = app.global_shortcut();
    // clear the previous registration, if any
    if let Some(prev) = state.registered_hotkey.lock().take() {
        if let Ok(s) = Shortcut::from_str(&prev) {
            let _ = gs.unregister(s);
        }
    }
    if let Ok(shortcut) = Shortcut::from_str(&combo) {
        gs.register(shortcut)?;
        *state.registered_hotkey.lock() = Some(combo);
    }
    Ok(())
}

/// Hotkey dispatcher: start/stop toggle for the configured combo.
pub fn on_hotkey(app: &AppHandle, _shortcut: &tauri_plugin_global_shortcut::Shortcut) {
    crate::dictation::toggle(app);
}

/// Emit a state change to the overlay window (pf://state).
pub fn emit_state(app: &AppHandle, state: WidgetState, message: Option<String>) {
    let payload = serde_json::json!({
        "state": state.as_str(),
        "message": message.unwrap_or_default(),
    });
    if let Err(e) = app.emit("pf://state", payload) {
        eprintln!("state emit failed: {e}");
    }
    // the overlay hides itself while idle
    if let Some(overlay) = app.get_webview_window("overlay") {
        match state {
            WidgetState::Idle | WidgetState::Success | WidgetState::Cancelled => {
                let _ = overlay.hide();
            }
            _ => {
                let _ = overlay.show();
                let _ = overlay.set_focus();
            }
        }
    }
}
