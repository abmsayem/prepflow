//! Tauri command layer (PRD §6 — one command per UI capability).
//! Commands are thin: they validate, delegate to prepflow-core or the
//! controller modules, and translate errors into strings the UI shows.

use prepflow_core::history::{ListQuery, Profile, Snippet, Store, Transcript};
use prepflow_core::pipeline::{self, StageConfig};
use prepflow_core::settings::Settings;
use prepflow_core::vocab::Rule;
#[cfg(feature = "network")]
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
#[cfg(feature = "network")]
use tauri::Emitter;

use crate::state::AppState;

fn store(app: &AppHandle) -> State<'_, parking_lot::Mutex<Store>> {
    app.state::<parking_lot::Mutex<Store>>()
}

/* ------------------------- app info ----------------------------------- */

#[tauri::command]
pub fn app_info() -> serde_json::Value {
    serde_json::json!({
        "name": "PrepFlow",
        "version": env!("CARGO_PKG_VERSION"),
        "features": {
            "local_asr": cfg!(feature = "local-asr"),
            "audio": cfg!(feature = "audio"),
            "insertion": cfg!(feature = "insertion"),
            "network": cfg!(feature = "network"),
            // demo subscription activation exists only in dev/demo builds
            "demo_licensing": cfg!(any(debug_assertions, feature = "demo-licensing")),
        },
    })
}

/* ------------------------- settings ----------------------------------- */

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> Settings {
    state.settings.read().clone()
}

#[tauri::command]
pub fn settings_save(new: Settings, app: AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    {
        let mut s = state.settings.write();
        let hotkey_changed = s.hotkey_start_stop != new.hotkey_start_stop;
        *s = new;
        state.save_settings().map_err(|e| e.to_string())?;
        if hotkey_changed {
            crate::state::register_hotkey(&app).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/* ------------------------- pipeline preview --------------------------- */

#[derive(Serialize)]
pub struct PipelinePreview {
    pub original: String,
    pub final_text: String,
    pub steps: Vec<pipeline::StepResult>,
}

#[tauri::command]
pub fn pipeline_preview(raw: String, app: AppHandle) -> Result<PipelinePreview, String> {
    let state = app.state::<AppState>();
    let settings = state.settings.read().clone();
    let rules = store(&app).lock().list_vocab().map_err(|e| e.to_string())?;
    let cfg = StageConfig {
        whitespace: settings.cleanup.whitespace,
        duplicates: settings.cleanup.duplicates,
        punctuation: settings.cleanup.punctuation,
        capitalization: settings.cleanup.capitalization,
        vocabulary: settings.cleanup.vocabulary,
    };
    let r = pipeline::run(&raw, &cfg, &rules);
    Ok(PipelinePreview {
        original: r.original,
        final_text: r.final_text,
        steps: r.steps,
    })
}

/* ------------------------- transcripts -------------------------------- */

#[derive(Deserialize, Default)]
pub struct ListArgs {
    pub query: Option<String>,
    pub language: Option<String>,
    pub range_days: Option<i64>,
    pub oldest_first: Option<bool>,
    pub limit: Option<i64>,
}

#[tauri::command]
pub fn transcripts_list(args: ListArgs, app: AppHandle) -> Result<Vec<Transcript>, String> {
    let q = ListQuery {
        query: args.query,
        language: args.language,
        range_days: args.range_days,
        oldest_first: args.oldest_first.unwrap_or(false),
        limit: args.limit,
    };
    store(&app)
        .lock()
        .list_transcripts(&q)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn transcript_get(id: i64, app: AppHandle) -> Result<Option<Transcript>, String> {
    store(&app)
        .lock()
        .get_transcript(id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn transcript_save(mut t: Transcript, app: AppHandle) -> Result<i64, String> {
    let now = now_ms();
    t.created_at = now;
    t.updated_at = now;
    t.word_count = pipeline::word_count(&t.cleaned_text) as i64;
    store(&app)
        .lock()
        .insert_transcript(&t)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn transcript_update_cleaned(id: i64, cleaned: String, app: AppHandle) -> Result<bool, String> {
    store(&app)
        .lock()
        .update_transcript_cleaned(
            id,
            &cleaned,
            pipeline::word_count(&cleaned) as i64,
            now_ms(),
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn transcript_set_refined(
    id: i64,
    refined: Option<String>,
    app: AppHandle,
) -> Result<bool, String> {
    store(&app)
        .lock()
        .set_transcript_refined(id, refined.as_deref(), now_ms())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn transcript_delete(id: i64, app: AppHandle) -> Result<bool, String> {
    store(&app)
        .lock()
        .delete_transcript(id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn transcripts_clear(app: AppHandle) -> Result<usize, String> {
    store(&app)
        .lock()
        .clear_transcripts()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn transcripts_count(app: AppHandle) -> Result<i64, String> {
    store(&app)
        .lock()
        .count_transcripts()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn transcripts_export_json(app: AppHandle) -> Result<serde_json::Value, String> {
    let list = store(&app)
        .lock()
        .list_transcripts(&ListQuery::default())
        .map_err(|e| e.to_string())?;
    serde_json::to_value(list).map_err(|e| e.to_string())
}

/* ------------------------- vocabulary --------------------------------- */

#[tauri::command]
pub fn vocab_list(app: AppHandle) -> Result<Vec<Rule>, String> {
    store(&app).lock().list_vocab().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vocab_upsert(rule: Rule, app: AppHandle) -> Result<i64, String> {
    store(&app)
        .lock()
        .upsert_vocab(&rule, now_ms())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn vocab_delete(id: i64, app: AppHandle) -> Result<bool, String> {
    store(&app)
        .lock()
        .delete_vocab(id)
        .map_err(|e| e.to_string())
}

/* ------------------------- snippets ----------------------------------- */

#[tauri::command]
pub fn snippets_list(app: AppHandle) -> Result<Vec<Snippet>, String> {
    store(&app)
        .lock()
        .list_snippets()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn snippet_upsert(snippet: Snippet, app: AppHandle) -> Result<i64, String> {
    store(&app)
        .lock()
        .upsert_snippet(&snippet, now_ms())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn snippet_delete(id: i64, app: AppHandle) -> Result<bool, String> {
    store(&app)
        .lock()
        .delete_snippet(id)
        .map_err(|e| e.to_string())
}

/* ------------------------- writing profiles --------------------------- */

#[tauri::command]
pub fn profiles_list(app: AppHandle) -> Result<Vec<Profile>, String> {
    store(&app)
        .lock()
        .list_profiles()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn profile_upsert(profile: Profile, app: AppHandle) -> Result<i64, String> {
    store(&app)
        .lock()
        .upsert_profile(&profile, now_ms())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn profile_delete(id: i64, app: AppHandle) -> Result<bool, String> {
    store(&app)
        .lock()
        .delete_profile(id)
        .map_err(|e| e.to_string())
}

/* ------------------------- models ------------------------------------- */

#[tauri::command]
pub fn models_status(app: AppHandle) -> Result<Vec<crate::models_manager::ModelStatus>, String> {
    let state = app.state::<AppState>();
    let active = state.settings.read().active_model.clone();
    Ok(crate::models_manager::status_list(&state.data_dir, &active))
}

#[tauri::command]
pub async fn models_download(
    model_id: String,
    app: AppHandle,
) -> Result<crate::models_manager::InstalledModel, String> {
    #[cfg(not(feature = "network"))]
    {
        let _ = model_id;
        let _ = &app;
        return Err(
            "This build was compiled without network features — model downloads are unavailable."
                .into(),
        );
    }
    #[cfg(feature = "network")]
    {
        let data_dir = app.state::<AppState>().data_dir.clone();
        let dest = crate::models_manager::model_file(&data_dir, &model_id);
        let app2 = app.clone();
        let progress_id = model_id.clone();
        let progress = move |done: u64, total: u64| {
            let _ = app2.emit(
                "pf://model-progress",
                serde_json::json!({ "model_id": progress_id, "done": done, "total": total }),
            );
        };
        let record = crate::models_manager::download_model(&model_id, &dest, &progress).await?;
        let mut list = crate::models_manager::load_installed(&data_dir);
        list.retain(|m| m.id != model_id);
        list.push(record.clone());
        crate::models_manager::save_installed(&data_dir, &list).map_err(|e| e.to_string())?;
        Ok(record)
    }
}

#[tauri::command]
pub fn models_activate(model_id: String, app: AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let installed = crate::models_manager::load_installed(&state.data_dir);
    if !installed.iter().any(|m| m.id == model_id) {
        return Err("Download the model first.".into());
    }
    state.settings.write().active_model = model_id.clone();
    state.save_settings().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn models_delete(model_id: String, app: AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let file = crate::models_manager::model_file(&state.data_dir, &model_id);
    std::fs::remove_file(file).map_err(|e| e.to_string())?;
    let mut list = crate::models_manager::load_installed(&state.data_dir);
    list.retain(|m| m.id != model_id);
    crate::models_manager::save_installed(&state.data_dir, &list).map_err(|e| e.to_string())?;
    if state.settings.read().active_model == model_id {
        state.settings.write().active_model = "whisper-tiny".into();
        state.save_settings().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn models_reveal_folder(app: AppHandle) -> Result<String, String> {
    let state = app.state::<AppState>();
    let dir = state.data_dir.join("models");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_str().unwrap_or_default().to_string())
}

/// Re-verifies an installed model file against its recorded checksum.
#[tauri::command]
pub fn models_verify(model_id: String, app: AppHandle) -> Result<bool, String> {
    let state = app.state::<AppState>();
    crate::models_manager::verify_installed(&state.data_dir, &model_id)
}

/// Names of the available microphone input devices (for the settings
/// picker). Capture itself uses the dictation path (AUD-003).
#[tauri::command]
pub fn audio_devices() -> Result<Vec<String>, String> {
    #[cfg(feature = "audio")]
    return crate::audio::list_input_devices();
    #[cfg(not(feature = "audio"))]
    Err("This build was compiled without audio capture (feature \"audio\").".into())
}

/* ------------------------- dictation ---------------------------------- */

#[tauri::command]
pub fn dictate_start(app: AppHandle) {
    crate::dictation::start(&app);
}

#[tauri::command]
pub fn dictate_stop(app: AppHandle) {
    crate::dictation::stop(&app);
}

#[tauri::command]
pub fn dictate_cancel(app: AppHandle) {
    crate::dictation::cancel(&app);
}

/// Mic level for the overlay meter — polled while recording. The
/// microphone test in onboarding/settings uses the real dictation path
/// (dictate_start) so exactly one capture path exists (AUD-003).
#[tauri::command]
pub fn mic_level(app: AppHandle) -> f32 {
    let session = app.state::<parking_lot::Mutex<crate::dictation::Session>>();
    let s = session.lock();
    let inner = s.inner.lock();
    let peak = inner.buffer.lock().peak;
    peak
}

/// Manual insertion from the review UI (after the user chose to insert).
#[tauri::command]
pub fn insert_text_now(text: String) -> Result<String, String> {
    match crate::insertion::type_text(&text) {
        crate::insertion::InsertOutcome::Inserted => Ok("inserted".into()),
        crate::insertion::InsertOutcome::TargetChanged => Err("target changed".into()),
        crate::insertion::InsertOutcome::Unavailable(e) => Err(e),
    }
}

/* ------------------------- licensing ---------------------------------- */

#[tauri::command]
pub async fn license_redeem(code: String, app: AppHandle) -> Result<serde_json::Value, String> {
    let state: AppState = app.state::<AppState>().inner().clone();
    let token = crate::licensing::redeem(&state, &code).await?;
    serde_json::to_value(token).map_err(|e| e.to_string())
}

#[tauri::command]
#[cfg_attr(not(feature = "network"), allow(unused_variables))]
pub async fn license_plans(app: AppHandle) -> Result<serde_json::Value, String> {
    let state: AppState = app.state::<AppState>().inner().clone();
    let plans = crate::licensing::fetch_plans(&state).await?;
    serde_json::to_value(plans).map_err(|e| e.to_string())
}

#[tauri::command]
#[cfg_attr(not(feature = "network"), allow(unused_variables))]
pub async fn license_checkout(plan: String, app: AppHandle) -> Result<serde_json::Value, String> {
    let state: AppState = app.state::<AppState>().inner().clone();
    let info = crate::licensing::create_checkout(&state, &plan).await?;
    serde_json::to_value(info).map_err(|e| e.to_string())
}

#[tauri::command]
#[cfg_attr(not(feature = "network"), allow(unused_variables))]
pub async fn license_lifetime_checkout(plan: String, app: AppHandle) -> Result<serde_json::Value, String> {
    let state: AppState = app.state::<AppState>().inner().clone();
    let info = crate::licensing::lifetime_checkout(&state, &plan).await?;
    serde_json::to_value(info).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn license_status(app: AppHandle) -> crate::licensing::LicenseStatus {
    let state: AppState = app.state::<AppState>().inner().clone();
    // an honest network flag: a real verification attempt decides whether
    // the gate runs online or in the offline grace window
    let network_ok = crate::licensing::sync_subscription(&state).await;
    crate::licensing::status_with(&state, network_ok)
}

#[tauri::command]
pub fn license_verify(app: AppHandle) -> Result<bool, String> {
    let state = app.state::<AppState>();
    let cache = crate::licensing::load_cache(&state);
    Ok(crate::licensing::verify_cached(&cache))
}

#[tauri::command]
#[cfg_attr(not(feature = "network"), allow(unused_variables))]
pub async fn license_devices(app: AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(feature = "network")]
    {
        let state: AppState = app.state::<AppState>().inner().clone();
        let cache = crate::licensing::load_cache(&state);
        let token = cache.token.ok_or("no license activated")?;
        let token_b64 = URL_SAFE_NO_PAD
            .encode(serde_json::to_string(&token).unwrap_or_default());
        let client = reqwest::Client::new();
        let resp = client
            .get(format!(
                "{}/v1/licenses/devices",
                crate::licensing::api_base(&state)
            ))
            .header("Authorization", format!("Bearer {token_b64}"))
            .header("X-Device-Id", &state.device_id)
            .send()
            .await
            .map_err(|e| format!("network failure: {e}"))?;
        resp.json().await.map_err(|e| e.to_string())
    }
    #[cfg(not(feature = "network"))]
    Err("This build was compiled without network features.".into())
}

#[tauri::command]
#[cfg_attr(not(feature = "network"), allow(unused_variables))]
pub async fn license_deactivate_device(device_id: String, app: AppHandle) -> Result<(), String> {
    #[cfg(feature = "network")]
    {
        let state: AppState = app.state::<AppState>().inner().clone();
        let cache = crate::licensing::load_cache(&state);
        let token = cache.token.ok_or("no license activated")?;
        let token_b64 = URL_SAFE_NO_PAD
            .encode(serde_json::to_string(&token).unwrap_or_default());
        let client = reqwest::Client::new();
        let resp = client
            .post(format!(
                "{}/v1/licenses/devices/deactivate",
                crate::licensing::api_base(&state)
            ))
            .header("Authorization", format!("Bearer {token_b64}"))
            .json(&serde_json::json!({ "device_id": device_id }))
            .send()
            .await
            .map_err(|e| format!("network failure: {e}"))?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(format!("deactivation failed: HTTP {}", resp.status()))
        }
    }
    #[cfg(not(feature = "network"))]
    Err("This build was compiled without network features.".into())
}

#[tauri::command]
pub async fn subscription_state(app: AppHandle) -> serde_json::Value {
    let state: AppState = app.state::<AppState>().inner().clone();
    // sync first (network attempt with a 5 s timeout), then gate with the
    // HONEST network flag — offline grace is enforced here, not assumed
    let network_ok = crate::licensing::sync_subscription(&state).await;
    let sub = crate::licensing::load_subscription(&state);
    let gate = prepflow_core::license::ai_gate(&sub, now_ms(), network_ok);
    serde_json::json!({
        "record": sub,
        "gate": { "allowed": gate.allowed, "state": format!("{:?}", gate.state), "message": gate.message },
        "network_ok": network_ok,
    })
}

/// Demo subscription activation — dev/demo builds only. Production builds
/// reject the call: real subscriptions are driven by the licensing service
/// (billing webhooks), never by a local button.
#[tauri::command]
pub fn subscription_activate_demo(app: AppHandle) -> Result<(), String> {
    if !cfg!(any(debug_assertions, feature = "demo-licensing")) {
        return Err("demo subscription activation is disabled in this build".into());
    }
    let state = app.state::<AppState>();
    crate::licensing::set_subscription_active(&state, 14);
    Ok(())
}

#[tauri::command]
pub fn subscription_cancel_demo(app: AppHandle) -> Result<(), String> {
    if !cfg!(any(debug_assertions, feature = "demo-licensing")) {
        return Err("demo subscription control is disabled in this build".into());
    }
    let state = app.state::<AppState>();
    crate::licensing::set_subscription_cancelled(&state);
    Ok(())
}

/* ------------------------- AI ----------------------------------------- */

#[tauri::command]
pub async fn ai_refine(
    action: String,
    text: String,
    instructions: String,
    consent: Option<bool>,
    app: AppHandle,
) -> Result<serde_json::Value, String> {
    let state: AppState = app.state::<AppState>().inner().clone();
    let settings = state.settings.read().clone();

    // privacy gate FIRST, in the native backend: no transcript text may
    // leave the device before the remote-processing disclosure is
    // accepted and (when enabled) the per-send confirmation is passed
    crate::ai::consent_gate(settings.ai_disclosure_accepted, settings.confirm_ai_send, consent)
        .map_err(|e| e.to_string())?;

    // subscription gate with an honest network flag: reachable → verified;
    // unreachable → cached record decides (72 h grace, then paused)
    let network_ok = crate::licensing::sync_subscription(&state).await;
    let sub = crate::licensing::load_subscription(&state);
    let gate = prepflow_core::license::ai_gate(&sub, now_ms(), network_ok);
    if !gate.allowed {
        return Err(gate.message);
    }
    let provider = settings.ai_provider_url.clone();
    if provider.is_empty() {
        return Err(crate::ai::AiError::NotConfigured.to_string());
    }
    let outcome = crate::ai::refine(&provider, "", &action, &text, &instructions)
        .await
        .map_err(|e| e.to_string())?;
    serde_json::to_value(outcome).map_err(|e| e.to_string())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
