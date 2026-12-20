//! Tauri 2 command handlers: thin `#[tauri::command]` wrappers over
//! `MorfService`. Every command returns `morf_core::schema::IpcResult<T>` so
//! the renderer sees a uniform `{ ok, data }` / `{ ok, error }` envelope.

use std::path::PathBuf;

use morf_core::schema::{
    AppConfigPatch, ExecutionPlan, FfmpegDownloadProgress, IpcResult, PresetTemplate,
    QueueEvent, SettingsView,
};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::service::{
    CancelDownloadResult, EnvDetectInput, EnvDetectResult, EnvDownloadFfmpegInput,
    MediaExpandPathsInput, MediaExpandPathsResult, MediaProbeInput, MediaProbeResult,
    MorfService, PlanCancelResult, PlanGenerateInput, PlanRepairInput, PlanRepairResult,
    PresetBuiltinIdsResult, PresetDeleteInput, PresetExportFileResult, PresetExportInput,
    PresetExportResult, PresetImportFileResult, PresetImportInput, PresetImportResult,
    PresetRenderInput, PresetSaveInput, QueueCancelInput, QueueCancelResult, QueueEnqueueInput,
    QueueEnqueueResult, QueueRetryInput, QueueRetryResult, QueueSnapshot, SettingsDeleteApiKeyInput,
    SettingsDeleteApiKeyResult, SettingsListOllamaModelsInput, SettingsListOllamaModelsResult,
    SettingsSetApiKeyInput, SettingsSetApiKeyResult, SettingsTestProviderInput,
    SettingsTestProviderResult, ShellOpenPathInput, ShellOpenPathResult, ShellPickFilesResult,
    ShellPickFolderResult, ShellShowInFolderInput, ShellShowInFolderResult,
};

pub const EVENT_QUEUE: &str = "morf://queue-event";
pub const EVENT_QUEUE_SNAPSHOT: &str = "morf://queue-snapshot";
pub const EVENT_DOWNLOAD_PROGRESS: &str = "morf://download-progress";

/* -------------------------------------------------------------------------- */
/* Environment                                                                */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn env_detect(
    service: State<'_, MorfService>,
    input: Option<EnvDetectInput>,
) -> Result<IpcResult<EnvDetectResult>, String> {
    let input = input.unwrap_or_default();
    Ok(IpcResult::ok(service.detect_environment(input.force_refresh).await))
}

#[tauri::command]
pub async fn env_download_ffmpeg(
    service: State<'_, MorfService>,
    input: Option<EnvDownloadFfmpegInput>,
) -> Result<IpcResult<EnvDetectResult>, String> {
    Ok(service.download_ffmpeg(input.unwrap_or_default()).await)
}

#[tauri::command]
pub fn env_cancel_download(service: State<'_, MorfService>) -> IpcResult<CancelDownloadResult> {
    service.cancel_download()
}

/* -------------------------------------------------------------------------- */
/* Media                                                                      */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn media_expand_paths(
    service: State<'_, MorfService>,
    input: Option<MediaExpandPathsInput>,
) -> Result<IpcResult<MediaExpandPathsResult>, String> {
    Ok(service.expand_paths(input.unwrap_or_default()).await)
}

#[tauri::command]
pub async fn media_probe(
    service: State<'_, MorfService>,
    input: Option<MediaProbeInput>,
) -> Result<IpcResult<MediaProbeResult>, String> {
    Ok(service.probe_paths(input.unwrap_or_default()).await)
}

/* -------------------------------------------------------------------------- */
/* Planner                                                                    */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn plan_generate(
    service: State<'_, MorfService>,
    input: PlanGenerateInput,
) -> Result<IpcResult<ExecutionPlan>, String> {
    Ok(service.generate_plan(input).await)
}

#[tauri::command]
pub async fn plan_repair(
    service: State<'_, MorfService>,
    input: PlanRepairInput,
) -> Result<IpcResult<PlanRepairResult>, String> {
    Ok(service.repair(input).await)
}

/// Abort the in-flight plan generation / repair request. Returns
/// `{ canceled: true }` when an active request was canceled; the pending
/// `plan_generate` call then resolves with error code `PLAN_CANCELED`.
#[tauri::command]
pub fn plan_cancel(service: State<'_, MorfService>) -> IpcResult<PlanCancelResult> {
    service.cancel_plan()
}

/* -------------------------------------------------------------------------- */
/* Queue                                                                      */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn queue_enqueue(
    service: State<'_, MorfService>,
    input: QueueEnqueueInput,
) -> Result<IpcResult<QueueEnqueueResult>, String> {
    Ok(service.enqueue(input).await)
}

#[tauri::command]
pub fn queue_cancel(
    service: State<'_, MorfService>,
    input: Option<QueueCancelInput>,
) -> IpcResult<QueueCancelResult> {
    service.cancel(input.unwrap_or_default())
}

#[tauri::command]
pub fn queue_retry(
    service: State<'_, MorfService>,
    input: QueueRetryInput,
) -> IpcResult<QueueRetryResult> {
    service.retry(input)
}

#[tauri::command]
pub fn queue_pause(service: State<'_, MorfService>) -> IpcResult<QueueSnapshot> {
    service.pause()
}

#[tauri::command]
pub fn queue_resume(service: State<'_, MorfService>) -> IpcResult<QueueSnapshot> {
    service.resume()
}

#[tauri::command]
pub fn queue_clear_finished(service: State<'_, MorfService>) -> IpcResult<QueueSnapshot> {
    service.clear_finished()
}

#[tauri::command]
pub fn queue_clear_succeeded(service: State<'_, MorfService>) -> IpcResult<QueueSnapshot> {
    service.clear_succeeded()
}

#[tauri::command]
pub fn queue_snapshot(service: State<'_, MorfService>) -> IpcResult<QueueSnapshot> {
    IpcResult::ok(service.snapshot())
}

/* -------------------------------------------------------------------------- */
/* Presets                                                                    */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub fn preset_list(service: State<'_, MorfService>) -> IpcResult<Vec<PresetTemplate>> {
    service.presets_list()
}

#[tauri::command]
pub fn preset_builtin_ids(service: State<'_, MorfService>) -> IpcResult<PresetBuiltinIdsResult> {
    service.presets_builtin_ids()
}

#[tauri::command]
pub fn preset_save(
    service: State<'_, MorfService>,
    input: PresetSaveInput,
) -> IpcResult<Vec<PresetTemplate>> {
    service.presets_save(input)
}

#[tauri::command]
pub fn preset_delete(
    service: State<'_, MorfService>,
    input: PresetDeleteInput,
) -> IpcResult<Vec<PresetTemplate>> {
    service.presets_delete(input)
}

#[tauri::command]
pub fn preset_export(
    service: State<'_, MorfService>,
    input: Option<PresetExportInput>,
) -> IpcResult<PresetExportResult> {
    service.presets_export(input.unwrap_or_default())
}

#[tauri::command]
pub fn preset_import(
    service: State<'_, MorfService>,
    input: PresetImportInput,
) -> IpcResult<PresetImportResult> {
    service.presets_import(input)
}

#[tauri::command]
pub fn preset_render(
    service: State<'_, MorfService>,
    input: PresetRenderInput,
) -> IpcResult<ExecutionPlan> {
    service.render_preset_plan(input)
}

#[tauri::command]
pub async fn preset_export_file(
    app: AppHandle,
    service: State<'_, MorfService>,
    input: Option<PresetExportInput>,
) -> Result<IpcResult<PresetExportFileResult>, String> {
    let input = input.unwrap_or_default();
    let json = match service.presets_export_json(input) {
        Ok(json) => json,
        Err(message) => return Ok(IpcResult::err("PRESET_EXPORT_FAILED", message)),
    };
    let file_path = app
        .dialog()
        .file()
        .add_filter("Morf Preset JSON", &["json"])
        .set_file_name("morf-presets.json")
        .blocking_save_file();
    let Some(file_path) = file_path else {
        return Ok(IpcResult::ok(PresetExportFileResult { saved_path: None }));
    };
    let path: PathBuf = match file_path.into_path() {
        Ok(path) => path,
        Err(error) => return Ok(IpcResult::err("PRESET_EXPORT_FAILED", error.to_string())),
    };
    if let Err(error) = tokio::fs::write(&path, json.as_bytes()).await {
        return Ok(IpcResult::err(
            "PRESET_EXPORT_FAILED",
            format!("Failed to write preset file: {error}"),
        ));
    }
    Ok(IpcResult::ok(PresetExportFileResult {
        saved_path: Some(path.to_string_lossy().into_owned()),
    }))
}

#[tauri::command]
pub async fn preset_import_file(
    app: AppHandle,
    service: State<'_, MorfService>,
) -> Result<IpcResult<PresetImportFileResult>, String> {
    let file_path = app
        .dialog()
        .file()
        .add_filter("Morf Preset JSON", &["json"])
        .blocking_pick_file();
    let Some(file_path) = file_path else {
        return Ok(IpcResult::ok(PresetImportFileResult {
            imported_count: 0,
            presets: service.preset_store().list(),
            canceled: true,
        }));
    };
    let path: PathBuf = match file_path.into_path() {
        Ok(path) => path,
        Err(error) => return Ok(IpcResult::err("PRESET_IMPORT_FAILED", error.to_string())),
    };
    let text = match tokio::fs::read_to_string(&path).await {
        Ok(text) => text,
        Err(error) => {
            return Ok(IpcResult::err(
                "PRESET_IMPORT_FAILED",
                format!("Failed to read preset file: {error}"),
            ));
        }
    };
    match service
        .preset_store()
        .import_json(&text)
        .map_err(|message| message)
    {
        Ok(outcome) => Ok(IpcResult::ok(PresetImportFileResult {
            imported_count: outcome.imported_count,
            presets: outcome.presets,
            canceled: false,
        })),
        Err(message) => Ok(IpcResult::err("PRESET_IMPORT_FAILED", message)),
    }
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                   */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub fn settings_get(service: State<'_, MorfService>) -> IpcResult<SettingsView> {
    IpcResult::ok(service.settings_view())
}

#[tauri::command]
pub fn settings_update(
    service: State<'_, MorfService>,
    patch: AppConfigPatch,
) -> IpcResult<SettingsView> {
    service.settings_update(patch)
}

#[tauri::command]
pub fn settings_set_api_key(
    service: State<'_, MorfService>,
    input: SettingsSetApiKeyInput,
) -> IpcResult<SettingsSetApiKeyResult> {
    service.settings_set_api_key(input)
}

#[tauri::command]
pub fn settings_delete_api_key(
    service: State<'_, MorfService>,
    input: SettingsDeleteApiKeyInput,
) -> IpcResult<SettingsDeleteApiKeyResult> {
    service.settings_delete_api_key(input)
}

#[tauri::command]
pub async fn settings_test_provider(
    service: State<'_, MorfService>,
    input: SettingsTestProviderInput,
) -> Result<IpcResult<SettingsTestProviderResult>, String> {
    Ok(service.settings_test_provider(input).await)
}

#[tauri::command]
pub async fn settings_list_ollama_models(
    service: State<'_, MorfService>,
    input: Option<SettingsListOllamaModelsInput>,
) -> Result<IpcResult<SettingsListOllamaModelsResult>, String> {
    Ok(service
        .settings_list_ollama_models(input.unwrap_or_default())
        .await)
}

/* -------------------------------------------------------------------------- */
/* Shell                                                                      */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn shell_pick_files(app: AppHandle) -> IpcResult<ShellPickFilesResult> {
    let files = app
        .dialog()
        .file()
        .add_filter(
            "Media files",
            &[
                "mp4", "mkv", "mov", "avi", "webm", "flv", "ts", "m4v", "mp3", "wav", "flac", "aac",
                "m4a", "ogg", "opus", "png", "jpg", "jpeg", "webp", "avif", "gif", "bmp", "tiff",
            ],
        )
        .add_filter("All files", &["*"])
        .blocking_pick_files();
    let paths = files
        .unwrap_or_default()
        .into_iter()
        .filter_map(|file| file.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    IpcResult::ok(ShellPickFilesResult { paths })
}

#[tauri::command]
pub async fn shell_pick_folder(app: AppHandle) -> IpcResult<ShellPickFolderResult> {
    let folder = app.dialog().file().blocking_pick_folder();
    let path = folder
        .and_then(|file| file.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned());
    IpcResult::ok(ShellPickFolderResult { path })
}

#[tauri::command]
pub fn shell_open_path(app: AppHandle, input: ShellOpenPathInput) -> IpcResult<ShellOpenPathResult> {
    match app.opener().open_path(input.path, None::<&str>) {
        Ok(()) => IpcResult::ok(ShellOpenPathResult {
            error: String::new(),
        }),
        Err(error) => IpcResult::ok(ShellOpenPathResult {
            error: error.to_string(),
        }),
    }
}

#[tauri::command]
pub fn shell_show_in_folder(
    app: AppHandle,
    input: ShellShowInFolderInput,
) -> IpcResult<ShellShowInFolderResult> {
    let ok = app.opener().reveal_item_in_dir(&input.path).is_ok();
    IpcResult::ok(ShellShowInFolderResult { ok })
}

/* -------------------------------------------------------------------------- */
/* Window                                                                     */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub fn window_minimize(window: tauri::WebviewWindow) -> IpcResult<serde_json::Value> {
    match window.minimize() {
        Ok(()) => IpcResult::ok(serde_json::Value::Null),
        Err(error) => IpcResult::err("WINDOW_ERROR", error.to_string()),
    }
}

#[tauri::command]
pub fn window_maximize_toggle(window: tauri::WebviewWindow) -> IpcResult<serde_json::Value> {
    let maximized = window.is_maximized().unwrap_or(false);
    let result = if maximized {
        window.unmaximize()
    } else {
        window.maximize()
    };
    match result {
        Ok(()) => IpcResult::ok(serde_json::json!({
            "maximized": window.is_maximized().unwrap_or(!maximized)
        })),
        Err(error) => IpcResult::err("WINDOW_ERROR", error.to_string()),
    }
}

#[tauri::command]
pub fn window_close(window: tauri::WebviewWindow) -> IpcResult<serde_json::Value> {
    match window.close() {
        Ok(()) => IpcResult::ok(serde_json::Value::Null),
        Err(error) => IpcResult::err("WINDOW_ERROR", error.to_string()),
    }
}

#[tauri::command]
pub fn window_is_maximized(window: tauri::WebviewWindow) -> IpcResult<serde_json::Value> {
    IpcResult::ok(serde_json::json!({
        "maximized": window.is_maximized().unwrap_or(false)
    }))
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/// Emit queue events to the renderer.
pub fn spawn_event_bridge(app: &AppHandle, service: &MorfService) {
    let app_handle = app.clone();
    service.set_queue_event_sink(std::sync::Arc::new(move |event: QueueEvent| {
        let _ = tauri::Emitter::emit(&app_handle, EVENT_QUEUE, &event);
    }));
    let app_handle = app.clone();
    service.set_download_event_sink(std::sync::Arc::new(move |event: FfmpegDownloadProgress| {
        let _ = tauri::Emitter::emit(&app_handle, EVENT_DOWNLOAD_PROGRESS, &event);
    }));
    let app_handle = app.clone();
    service.set_snapshot_sink(std::sync::Arc::new(move |snapshot: QueueSnapshot| {
        let _ = tauri::Emitter::emit(&app_handle, EVENT_QUEUE_SNAPSHOT, &snapshot);
    }));
}

/// Resolve the app data directory for config/presets/bin storage.
pub fn resolve_user_data_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("dev.morf.desktop"))
}
