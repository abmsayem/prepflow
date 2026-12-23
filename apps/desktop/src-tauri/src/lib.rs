//! App entry: window setup, tray, overlay, hotkeys, state wiring.

pub mod ai;
pub mod asr;
pub mod audio;
pub mod commands;
pub mod dictation;
pub mod insertion;
pub mod licensing;
pub mod models_manager;
pub mod state;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WebviewWindowBuilder,
};

const TRAY_TOOLTIP: &str = "PrepFlow — press the global shortcut to dictate";

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // a second launch just focuses the existing window
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        state::on_hotkey(app, shortcut);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // ---- persistent state ------------------------------------------------
            let app_state = state::AppState::init(app.handle())?;
            app.manage(app_state);
            app.manage(parking_lot::Mutex::new(dictation::Session::new()));
            #[cfg(feature = "audio")]
            app.manage(parking_lot::Mutex::new(
                None::<crate::audio::capture::Recorder>,
            ));

            // ---- floating dictation overlay --------------------------------------
            // A small frameless, always-on-top window that shows the widget UI
            // (overlay.html). It is hidden while idle.
            let overlay = WebviewWindowBuilder::new(
                app,
                "overlay",
                tauri::WebviewUrl::App("overlay.html".into()),
            )
            .title("PrepFlow")
            .inner_size(340.0, 84.0)
            .decorations(false)
            // solid panel: avoids macOS's private-API requirement for
            // transparent windows while keeping the compact widget look
            .transparent(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .visible(false)
            .shadow(true)
            .build()?;
            overlay.set_ignore_cursor_events(false).ok();

            // ---- tray ------------------------------------------------------------
            let open = MenuItem::with_id(app, "open", "Open PrepFlow", true, None::<&str>)?;
            let dictate = MenuItem::with_id(app, "dictate", "Dictate now", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit PrepFlow", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &dictate, &quit])?;
            let _tray = TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip(TRAY_TOOLTIP)
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "dictate" => dictation::toggle(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                })
                .build(app)?;

            // ---- global shortcut from settings ------------------------------------
            state::register_hotkey(app.handle())?;

            state::emit_state(app.handle(), state::WidgetState::Idle, None);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::settings_get,
            commands::settings_save,
            commands::pipeline_preview,
            // transcripts / history
            commands::transcripts_list,
            commands::transcript_save,
            commands::transcript_get,
            commands::transcript_update_cleaned,
            commands::transcript_set_refined,
            commands::transcript_delete,
            commands::transcripts_clear,
            commands::transcripts_count,
            commands::transcripts_export_json,
            // vocabulary
            commands::vocab_list,
            commands::vocab_upsert,
            commands::vocab_delete,
            // snippets
            commands::snippets_list,
            commands::snippet_upsert,
            commands::snippet_delete,
            // writing profiles
            commands::profiles_list,
            commands::profile_upsert,
            commands::profile_delete,
            // models
            commands::models_status,
            commands::models_download,
            commands::models_activate,
            commands::models_delete,
            commands::models_reveal_folder,
            commands::models_verify,
            // dictation
            commands::dictate_start,
            commands::dictate_stop,
            commands::dictate_cancel,
            commands::insert_text_now,
            // audio devices (settings picker)
            commands::audio_devices,
            // licensing
            commands::license_plans,
            commands::license_checkout,
            commands::license_lifetime_checkout,
            commands::license_status,
            commands::license_redeem,
            commands::license_verify,
            commands::license_devices,
            commands::license_deactivate_device,
            commands::subscription_state,
            commands::subscription_activate_demo,
            commands::subscription_cancel_demo,
            // AI
            commands::ai_refine,
        ])
        .run(tauri::generate_context!())
        .expect("error while running PrepFlow");
}
