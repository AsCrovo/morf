//! Morf Tauri 2 host entry point.
//!
//! This crate is intentionally thin: it wires `morf-core` into Tauri commands,
//! forwards queue/download events to the renderer, plugs in the native dialog
//! and opener plugins, and guarantees no orphan `ffmpeg.exe` child processes
//! survive application exit.

pub mod commands;
pub mod service;

use tauri::{Manager, RunEvent, WindowEvent};

use crate::commands::{EVENT_DOWNLOAD_PROGRESS, EVENT_QUEUE, EVENT_QUEUE_SNAPSHOT};
use crate::service::MorfService;

/// Event names emitted by the host (kept public for integration harnesses).
pub const QUEUE_EVENT_NAME: &str = EVENT_QUEUE;
pub const QUEUE_SNAPSHOT_EVENT_NAME: &str = EVENT_QUEUE_SNAPSHOT;
pub const DOWNLOAD_PROGRESS_EVENT_NAME: &str = EVENT_DOWNLOAD_PROGRESS;

/// Build and run the Morf desktop application.
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let app_handle = app.handle().clone();
            let user_data_dir = commands::resolve_user_data_dir(&app_handle);
            std::fs::create_dir_all(&user_data_dir).ok();
            let service = MorfService::new(user_data_dir);
            // Load config eagerly so defaults are persisted on first launch.
            let _ = service.config_store().load();
            commands::spawn_event_bridge(&app_handle, &service);
            app.manage(service);

            // The window is declared in tauri.conf.json with label "main".
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::env_detect,
            commands::env_download_ffmpeg,
            commands::env_cancel_download,
            commands::media_expand_paths,
            commands::media_probe,
            commands::plan_generate,
            commands::plan_repair,
            commands::plan_cancel,
            commands::queue_enqueue,
            commands::queue_cancel,
            commands::queue_retry,
            commands::queue_pause,
            commands::queue_resume,
            commands::queue_clear_finished,
            commands::queue_clear_succeeded,
            commands::queue_snapshot,
            commands::preset_list,
            commands::preset_builtin_ids,
            commands::preset_save,
            commands::preset_delete,
            commands::preset_export,
            commands::preset_import,
            commands::preset_render,
            commands::preset_export_file,
            commands::preset_import_file,
            commands::settings_get,
            commands::settings_update,
            commands::settings_set_api_key,
            commands::settings_delete_api_key,
            commands::settings_test_provider,
            commands::settings_list_ollama_models,
            commands::shell_pick_files,
            commands::shell_pick_folder,
            commands::shell_open_path,
            commands::shell_show_in_folder,
            commands::window_minimize,
            commands::window_maximize_toggle,
            commands::window_close,
            commands::window_is_maximized,
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                // Cancel active jobs and terminate ffmpeg child processes as
                // soon as the user closes the window so nothing lingers.
                if let Some(service) = window.try_state::<MorfService>() {
                    service.shutdown();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the Morf Tauri application");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            if let Some(service) = app_handle.try_state::<MorfService>() {
                service.shutdown();
            }
        }
        _ => {}
    });
}
