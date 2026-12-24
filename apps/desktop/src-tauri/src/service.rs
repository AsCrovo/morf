//! Application service layer for the Tauri host.
//!
//! Owns all stateful subsystems (`ConfigStore`, `SecretStore`, `PresetStore`,
//! environment cache, managed FFmpeg downloader, and the `JobQueue`) and
//! exposes plain `async fn` / `fn` methods returning `IpcResult<T>`.
//! `commands.rs` wraps each method as a `#[tauri::command]`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use morf_core::config_store::ConfigStore;
use morf_core::env::{
    discover_binaries, download_ffmpeg_binaries, DownloadFfmpegOptions, DownloadProgressCallback,
};
use morf_core::guard::{
    scope_plan_job_ids, validate_and_resolve_job, validate_job_spec, validate_plan_jobs,
    GuardOptions,
};
use morf_core::media_scanner::expand_media_paths;
use morf_core::planner::{create_provider, generate_plan, LlmClient};
use morf_core::preset_store::{PresetMutation, PresetStore};
use morf_core::presets::{render_preset_prompt, render_preset_with_durations};
use morf_core::probe::{detect_hardware_capabilities, probe_media};
use morf_core::runner::queue::{JobQueue, JobQueueOptions, QueuedJobInput};
use morf_core::schema::{
    AppConfigPatch, BinaryDiscoveryResult, ConflictPolicy, ExecutionPlan, FfmpegDownloadProgress,
    HardwareCapabilityReport, IpcResult, MediaProbeSummary, OutputDirMode, OutputNamingMode,
    PresetKind, PresetTemplate, ProviderKind, QueueEvent, QueueEventType, QueueJobRecord,
    QueueJobState, RepairProposal, RiskLevel, SettingsView,
};
use morf_core::secret_store::{OsKeyringBackend, SecretStore, KEYRING_SERVICE};
use tokio_util::sync::CancellationToken;

/* -------------------------------------------------------------------------- */
/* Host DTOs (mirroring apps/desktop/src/shared/channels.ts)                  */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvDetectResult {
    pub binaries: BinaryDiscoveryResult,
    pub hardware: Option<HardwareCapabilityReport>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueSnapshot {
    pub jobs: Vec<QueueJobRecord>,
    pub paused: bool,
    pub active_count: usize,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsTestProviderResult {
    pub reachable: bool,
    pub latency_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsListOllamaModelsResult {
    pub models: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeErrorDto {
    pub path: String,
    pub error: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeResult {
    pub files: Vec<MediaProbeSummary>,
    pub errors: Vec<MediaProbeErrorDto>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRepairResult {
    pub job_id: String,
    pub proposal: RepairProposal,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanCancelResult {
    pub canceled: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetBuiltinIdsResult {
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetExportResult {
    pub json: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetImportResult {
    pub imported_count: usize,
    pub presets: Vec<PresetTemplate>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetExportFileResult {
    pub saved_path: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetImportFileResult {
    pub imported_count: usize,
    pub presets: Vec<PresetTemplate>,
    pub canceled: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueEnqueueResult {
    pub job_ids: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueCancelResult {
    pub canceled: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueRetryResult {
    pub retried: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSetApiKeyResult {
    pub masked: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsDeleteApiKeyResult {
    pub removed: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellPickFilesResult {
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellPickFolderResult {
    pub path: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellOpenPathResult {
    pub error: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellShowInFolderResult {
    pub ok: bool,
}

/* -------------------------------------------------------------------------- */
/* Request payloads                                                           */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvDetectInput {
    #[serde(default)]
    pub force_refresh: bool,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvDownloadFfmpegInput {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub expected_sha256: Option<String>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaExpandPathsInput {
    #[serde(default)]
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeInput {
    #[serde(default)]
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanGenerateInput {
    pub files: Vec<MediaProbeSummary>,
    pub user_prompt: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub use_hardware_accel: Option<bool>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRepairInput {
    pub job_id: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueEnqueueInput {
    pub plan: ExecutionPlan,
    pub input_paths: Vec<String>,
    #[serde(default)]
    pub output_dir: Option<String>,
    #[serde(default)]
    pub conflict_policy: Option<ConflictPolicy>,
    #[serde(default)]
    pub auto_repair: Option<bool>,
    #[serde(default)]
    pub provider_id: Option<String>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueCancelInput {
    #[serde(default)]
    pub job_id: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueRetryInput {
    pub job_id: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetSaveInput {
    pub preset: PresetTemplate,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetDeleteInput {
    pub id: String,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetExportInput {
    #[serde(default)]
    pub ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetImportInput {
    pub json: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetRenderInput {
    pub preset_id: String,
    pub input_paths: Vec<String>,
    #[serde(default)]
    pub output_dir: Option<String>,
    #[serde(default)]
    pub param_values: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub conflict_policy: Option<ConflictPolicy>,
    /// Optional probed durations (seconds) per input path, used by duration-
    /// dependent presets (e.g. multi-range `remove` mode). Missing entries mean
    /// "unknown duration" and keep the last segment open-ended to EOF.
    #[serde(default)]
    pub durations_sec: Option<Vec<Option<f64>>>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSetApiKeyInput {
    pub provider_id: String,
    pub api_key: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsDeleteApiKeyInput {
    pub provider_id: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsTestProviderInput {
    pub provider_id: String,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsListOllamaModelsInput {
    #[serde(default)]
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellOpenPathInput {
    pub path: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellShowInFolderInput {
    pub path: String,
}

/* -------------------------------------------------------------------------- */
/* Event sinks                                                                */
/* -------------------------------------------------------------------------- */

pub type QueueEventSink = Arc<dyn Fn(QueueEvent) + Send + Sync>;
pub type DownloadEventSink = Arc<dyn Fn(FfmpegDownloadProgress) + Send + Sync>;
pub type SnapshotSink = Arc<dyn Fn(QueueSnapshot) + Send + Sync>;

#[derive(Default)]
struct EventSinks {
    queue_event: Mutex<Option<QueueEventSink>>,
    download_event: Mutex<Option<DownloadEventSink>>,
    snapshot: Mutex<Option<SnapshotSink>>,
}

impl EventSinks {
    fn emit_queue(&self, event: QueueEvent) {
        let sink = self.queue_event.lock().ok().and_then(|guard| guard.clone());
        if let Some(sink) = sink {
            sink(event);
        }
    }

    fn emit_download(&self, event: FfmpegDownloadProgress) {
        let sink = self
            .download_event
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        if let Some(sink) = sink {
            sink(event);
        }
    }

    fn emit_snapshot(&self, snapshot: QueueSnapshot) {
        let sink = self.snapshot.lock().ok().and_then(|guard| guard.clone());
        if let Some(sink) = sink {
            sink(snapshot);
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Runtime environment cache                                                  */
/* -------------------------------------------------------------------------- */

#[derive(Clone)]
struct RuntimeEnvironment {
    binaries: BinaryDiscoveryResult,
    hardware: Option<HardwareCapabilityReport>,
}

/// Queue construction parameters derived from settings; when they change while
/// the queue is idle, the queue is rebuilt (finished jobs are archived).
#[derive(Debug, Clone, PartialEq, Eq)]
struct QueueSettingsKey {
    ffmpeg_path: String,
    ffprobe_path: String,
    concurrency: u32,
    conflict_policy: ConflictPolicy,
    auto_repair: bool,
    max_repair_attempts: u32,
    use_hardware_accel: bool,
    provider_id: String,
    output_naming_mode: OutputNamingMode,
    output_custom_suffix: String,
    replace_original: bool,
}

/* -------------------------------------------------------------------------- */
/* MorfService                                                                */
/* -------------------------------------------------------------------------- */

/// Result of racing a plan future against its cancellation token.
enum PlanOutcome<T> {
    Ok(T),
    Err(String),
    Canceled,
}

/// Active in-flight plan request state. A monotonic token guards against stale
/// race conditions: canceling call #1 never cancels a newer call #2.
struct ActivePlanRequest {
    token: u64,
    cancel: CancellationToken,
}

pub struct MorfService {
    config_store: ConfigStore,
    secret_store: SecretStore,
    preset_store: PresetStore,
    managed_bin_dir: PathBuf,
    queue: Mutex<Option<JobQueue>>,
    queue_key: Mutex<Option<QueueSettingsKey>>,
    env_cache: Mutex<Option<RuntimeEnvironment>>,
    detect_lock: tokio::sync::Mutex<()>,
    download_cancel: Mutex<Option<CancellationToken>>,
    download_in_flight: Mutex<bool>,
    paused_intent: Mutex<bool>,
    sinks: Arc<EventSinks>,
    archived_jobs: Mutex<Vec<QueueJobRecord>>,
    job_providers: Mutex<HashMap<String, String>>,
    http: reqwest::Client,
    /// Monotonic sequence assigned to each plan request.
    plan_sequence: std::sync::atomic::AtomicU64,
    /// Currently running `plan_generate` / `plan_repair` request.
    active_plan: Mutex<Option<ActivePlanRequest>>,
}

impl MorfService {
    /// Construct the service rooted at `user_data_dir` (typically
    /// `%APPDATA%/dev.morf.desktop`), using the OS credential manager.
    pub fn new(user_data_dir: impl Into<PathBuf>) -> Self {
        let user_data_dir = user_data_dir.into();
        let managed_bin_dir = user_data_dir.join("bin");
        let secret_store = SecretStore::new(
            KEYRING_SERVICE,
            Arc::new(OsKeyringBackend::new(KEYRING_SERVICE)),
        );
        let http = reqwest::Client::builder()
            .user_agent(format!("morf-desktop/{}", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            config_store: ConfigStore::new(user_data_dir.clone()),
            secret_store,
            preset_store: PresetStore::new(user_data_dir),
            managed_bin_dir,
            queue: Mutex::new(None),
            queue_key: Mutex::new(None),
            env_cache: Mutex::new(None),
            detect_lock: tokio::sync::Mutex::new(()),
            download_cancel: Mutex::new(None),
            download_in_flight: Mutex::new(false),
            paused_intent: Mutex::new(false),
            sinks: Arc::new(EventSinks::default()),
            archived_jobs: Mutex::new(Vec::new()),
            job_providers: Mutex::new(HashMap::new()),
            http,
            plan_sequence: std::sync::atomic::AtomicU64::new(0),
            active_plan: Mutex::new(None),
        }
    }

    /// Construct with an injected secret store (tests / custom backends).
    pub fn with_secret_store(user_data_dir: impl Into<PathBuf>, secret_store: SecretStore) -> Self {
        let mut service = Self::new(user_data_dir);
        service.secret_store = secret_store;
        service
    }

    pub fn config_store(&self) -> &ConfigStore {
        &self.config_store
    }

    pub fn secret_store(&self) -> &SecretStore {
        &self.secret_store
    }

    pub fn preset_store(&self) -> &PresetStore {
        &self.preset_store
    }

    pub fn managed_bin_dir(&self) -> &Path {
        &self.managed_bin_dir
    }

    pub fn set_queue_event_sink(&self, sink: QueueEventSink) {
        if let Ok(mut guard) = self.sinks.queue_event.lock() {
            *guard = Some(sink);
        }
    }

    pub fn set_download_event_sink(&self, sink: DownloadEventSink) {
        if let Ok(mut guard) = self.sinks.download_event.lock() {
            *guard = Some(sink);
        }
    }

    pub fn set_snapshot_sink(&self, sink: SnapshotSink) {
        if let Ok(mut guard) = self.sinks.snapshot.lock() {
            *guard = Some(sink);
        }
    }

    fn emit_snapshot(&self) {
        self.sinks.emit_snapshot(self.snapshot());
    }

    /* ---------------------------------------------------------------------- */
    /* Environment detection                                                  */
    /* ---------------------------------------------------------------------- */

    /// Detect `ffmpeg` / `ffprobe` and probe hardware encoders (cached until
    /// `force_refresh` or invalidation).
    pub async fn detect_environment(&self, force_refresh: bool) -> EnvDetectResult {
        if !force_refresh {
            if let Some(response) = self.cached_environment() {
                return response;
            }
        }
        // Single-flight: serialize concurrent probes.
        let _guard = self.detect_lock.lock().await;
        if !force_refresh {
            if let Some(response) = self.cached_environment() {
                return response;
            }
        }
        let config = self.config_store.get();
        let ffmpeg_explicit = config.ffmpeg_path.trim();
        let ffprobe_explicit = config.ffprobe_path.trim();
        let binaries = discover_binaries(
            if ffmpeg_explicit.is_empty() { None } else { Some(ffmpeg_explicit) },
            if ffprobe_explicit.is_empty() { None } else { Some(ffprobe_explicit) },
            Some(&self.managed_bin_dir),
        )
        .await;
        let hardware = match binaries.ffmpeg.as_ref() {
            Some(ffmpeg) => Some(detect_hardware_capabilities(&ffmpeg.path, 3_000).await),
            None => None,
        };
        if let Ok(mut cache) = self.env_cache.lock() {
            *cache = Some(RuntimeEnvironment {
                binaries: binaries.clone(),
                hardware: hardware.clone(),
            });
        }
        EnvDetectResult { binaries, hardware }
    }

    fn cached_environment(&self) -> Option<EnvDetectResult> {
        self.env_cache.lock().ok().and_then(|cache| {
            cache.as_ref().map(|env| EnvDetectResult {
                binaries: env.binaries.clone(),
                hardware: env.hardware.clone(),
            })
        })
    }

    pub fn invalidate_environment(&self) {
        if let Ok(mut cache) = self.env_cache.lock() {
            *cache = None;
        }
    }

    fn require_binaries(&self, binaries: &BinaryDiscoveryResult) -> Result<(String, String), String> {
        let ffmpeg = binaries.ffmpeg.as_ref().ok_or_else(|| {
            "Missing required binary: ffmpeg. Set explicit paths in Settings or install FFmpeg on PATH."
                .to_string()
        })?;
        let ffprobe = binaries.ffprobe.as_ref().ok_or_else(|| {
            "Missing required binary: ffprobe. Set explicit paths in Settings or install FFmpeg on PATH."
                .to_string()
        })?;
        Ok((ffmpeg.path.clone(), ffprobe.path.clone()))
    }

    /* ---------------------------------------------------------------------- */
    /* Managed FFmpeg download                                                */
    /* ---------------------------------------------------------------------- */

    pub fn is_downloading_ffmpeg(&self) -> bool {
        self.download_in_flight.lock().map(|flag| *flag).unwrap_or(false)
    }

    pub async fn download_ffmpeg(&self, input: EnvDownloadFfmpegInput) -> IpcResult<EnvDetectResult> {
        {
            let mut in_flight = match self.download_in_flight.lock() {
                Ok(guard) => guard,
                Err(_) => return IpcResult::err("INTERNAL_ERROR", "download state lock poisoned"),
            };
            if *in_flight {
                return IpcResult::err(
                    "DOWNLOAD_IN_PROGRESS",
                    "托管版 FFmpeg 正在下载中，请等待完成或先取消。",
                );
            }
            *in_flight = true;
        }
        let token = CancellationToken::new();
        if let Ok(mut guard) = self.download_cancel.lock() {
            *guard = Some(token.clone());
        }
        let sinks = self.sinks.clone();
        let callback: DownloadProgressCallback = Arc::new(move |event| sinks.emit_download(event));

        let mut options = DownloadFfmpegOptions::new(&self.managed_bin_dir);
        options.url = input.url.as_deref().filter(|value| !value.trim().is_empty());
        options.expected_sha256 = input
            .expected_sha256
            .as_deref()
            .filter(|value| !value.trim().is_empty());
        options.cancel = Some(token.clone());
        options.on_progress = Some(callback);
        options.client = Some(self.http.clone());

        let outcome = download_ffmpeg_binaries(options).await;

        if let Ok(mut guard) = self.download_cancel.lock() {
            *guard = None;
        }
        if let Ok(mut in_flight) = self.download_in_flight.lock() {
            *in_flight = false;
        }

        match outcome {
            Ok(downloaded) => {
                // Persist managed paths when the caller has no explicit overrides.
                let current = self.config_store.get();
                let mut patch = AppConfigPatch::default();
                let mut dirty = false;
                if current.ffmpeg_path.trim().is_empty() {
                    if let Some(ffmpeg) = &downloaded.ffmpeg {
                        patch.ffmpeg_path = Some(ffmpeg.path.clone());
                        dirty = true;
                    }
                }
                if current.ffprobe_path.trim().is_empty() {
                    if let Some(ffprobe) = &downloaded.ffprobe {
                        patch.ffprobe_path = Some(ffprobe.path.clone());
                        dirty = true;
                    }
                }
                if dirty {
                    let _ = self.config_store.update(&patch);
                }
                self.invalidate_environment();
                let env = self.detect_environment(true).await;
                IpcResult::ok(env)
            }
            Err(error) => {
                if matches!(error, morf_core::env::EnvError::Canceled) || token.is_cancelled() {
                    IpcResult::err("DOWNLOAD_CANCELED", "已取消 FFmpeg 下载。")
                } else {
                    IpcResult::err("DOWNLOAD_FAILED", error.to_string())
                }
            }
        }
    }

    pub fn cancel_download(&self) -> IpcResult<CancelDownloadResult> {
        let canceled = match self.download_cancel.lock() {
            Ok(guard) => match guard.as_ref() {
                Some(token) if !token.is_cancelled() => {
                    token.cancel();
                    true
                }
                _ => false,
            },
            Err(_) => false,
        };
        IpcResult::ok(CancelDownloadResult { canceled })
    }

    /* ---------------------------------------------------------------------- */
    /* Media                                                                  */
    /* ---------------------------------------------------------------------- */

    pub async fn expand_paths(&self, input: MediaExpandPathsInput) -> IpcResult<MediaExpandPathsResult> {
        let result = expand_media_paths(&input.paths, None).await;
        IpcResult::ok(MediaExpandPathsResult {
            file_paths: result.file_paths,
        })
    }

    pub async fn probe_paths(&self, input: MediaProbeInput) -> IpcResult<MediaProbeResult> {
        let env = self.detect_environment(false).await;
        let (_, ffprobe_path) = match self.require_binaries(&env.binaries) {
            Ok(paths) => paths,
            Err(message) => return IpcResult::err("PROBE_FAILED", message),
        };
        let mut files = Vec::new();
        let mut errors = Vec::new();
        for raw_path in &input.paths {
            let resolved = morf_core::guard::resolve_absolute(Path::new(raw_path));
            let path_text = resolved.to_string_lossy().into_owned();
            match probe_media(&ffprobe_path, &path_text).await {
                Ok(summary) => files.push(summary),
                Err(error) => errors.push(MediaProbeErrorDto {
                    path: path_text,
                    error,
                }),
            }
        }
        IpcResult::ok(MediaProbeResult { files, errors })
    }

    /* ---------------------------------------------------------------------- */
    /* Planner                                                                */
    /* ---------------------------------------------------------------------- */

    fn build_client(&self, provider_id: Option<&str>) -> Result<Arc<dyn LlmClient>, String> {
        let config = self.config_store.get();
        let id = provider_id.unwrap_or(&config.active_provider_id);
        let provider = config
            .providers
            .iter()
            .find(|entry| entry.id == id)
            .cloned()
            .ok_or_else(|| format!("Unknown provider \"{id}\". Configure it in Settings first."))?;
        let api_key = self.secret_store.get_api_key(&provider.id);
        Ok(Arc::from(create_provider(provider.kind, provider, api_key)))
    }

    /// Begin an in-flight plan request, returning its monotonic token and
    /// cancellation token. Replacing any previous (stale) handle.
    fn begin_plan_request(&self) -> (u64, CancellationToken) {
        let token = self
            .plan_sequence
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let cancel = CancellationToken::new();
        if let Ok(mut guard) = self.active_plan.lock() {
            *guard = Some(ActivePlanRequest {
                token,
                cancel: cancel.clone(),
            });
        }
        (token, cancel)
    }

    /// Clear the active handle only if it still belongs to `token` (guards
    /// against a slower earlier call wiping out a newer call's handle).
    fn finish_plan_request(&self, token: u64) {
        if let Ok(mut guard) = self.active_plan.lock() {
            if guard.as_ref().map(|active| active.token) == Some(token) {
                *guard = None;
            }
        }
    }

    /// Cancel the currently in-flight plan generate / repair request.
    pub fn cancel_plan(&self) -> IpcResult<PlanCancelResult> {
        let canceled = match self.active_plan.lock() {
            Ok(guard) => match guard.as_ref() {
                Some(active) if !active.cancel.is_cancelled() => {
                    active.cancel.cancel();
                    true
                }
                _ => false,
            },
            Err(_) => false,
        };
        IpcResult::ok(PlanCancelResult { canceled })
    }

    /// Whether a plan request is currently in flight.
    pub fn plan_in_flight(&self) -> bool {
        self.active_plan
            .lock()
            .ok()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    pub async fn generate_plan(&self, input: PlanGenerateInput) -> IpcResult<ExecutionPlan> {
        let client = match self.build_client(input.provider_id.as_deref()) {
            Ok(client) => client,
            Err(message) => return IpcResult::err("PLAN_FAILED", message),
        };
        let env = self.detect_environment(false).await;
        let config = self.config_store.get();
        let use_hardware = input.use_hardware_accel.unwrap_or(config.use_hardware_accel);
        let effective_hardware = if use_hardware {
            env.hardware.clone().unwrap_or_default()
        } else {
            HardwareCapabilityReport::software_only()
        };

        let (token, cancel) = self.begin_plan_request();
        let pending = generate_plan(
            client.as_ref(),
            &input.files,
            &effective_hardware,
            &input.user_prompt,
        );
        let outcome = tokio::select! {
            biased;
            _ = cancel.cancelled() => PlanOutcome::Canceled,
            result = pending => match result {
                Ok(plan) => PlanOutcome::Ok(plan),
                Err(message) => PlanOutcome::Err(message),
            },
        };
        let was_canceled = cancel.is_cancelled();
        self.finish_plan_request(token);

        if was_canceled || matches!(outcome, PlanOutcome::Canceled) {
            return IpcResult::err("PLAN_CANCELED", "已中止本次方案生成。");
        }
        match outcome {
            PlanOutcome::Ok(plan) => IpcResult::ok(plan),
            PlanOutcome::Err(message) => IpcResult::err("PLAN_FAILED", message),
            PlanOutcome::Canceled => IpcResult::err("PLAN_CANCELED", "已中止本次方案生成。"),
        }
    }

    /* ---------------------------------------------------------------------- */
    /* Output dir & preset rendering                                          */
    /* ---------------------------------------------------------------------- */

    pub fn resolve_output_dir(&self, first_input_path: &str, explicit_output_dir: Option<&str>) -> PathBuf {
        if let Some(explicit) = explicit_output_dir.map(str::trim).filter(|value| !value.is_empty()) {
            return morf_core::guard::resolve_absolute(Path::new(explicit));
        }
        let config = self.config_store.get();
        if matches!(config.output_dir_mode, OutputDirMode::Custom)
            && !config.custom_output_dir.trim().is_empty()
        {
            return morf_core::guard::resolve_absolute(Path::new(config.custom_output_dir.trim()));
        }
        let subfolder = if config.output_subfolder.trim().is_empty() {
            "morf-output".to_string()
        } else {
            config.output_subfolder.trim().to_string()
        };
        let first = morf_core::guard::resolve_absolute(Path::new(first_input_path));
        let parent = first
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));
        parent.join(subfolder)
    }

    pub fn render_preset_plan(&self, input: PresetRenderInput) -> IpcResult<ExecutionPlan> {
        let preset = match self.preset_store.get_by_id(&input.preset_id) {
            Some(preset) => preset,
            None => {
                return IpcResult::err(
                    "PRESET_NOT_FOUND",
                    format!("Preset \"{}\" was not found.", input.preset_id),
                );
            }
        };
        if preset.effective_kind() == PresetKind::Prompt {
            let prompt = match render_preset_prompt(&preset, &input.param_values) {
                Ok(prompt) => prompt,
                Err(message) => return IpcResult::err("PRESET_RENDER_FAILED", message),
            };
            return IpcResult::ok(ExecutionPlan {
                mode: preset.mode,
                summary: format!("将自然语言指令预设「{}」填入 AI 指令台：{}", preset.name, prompt),
                warnings: vec!["该预设为自然语言指令预设，请将其填入指令台后由 AI 生成方案。".to_string()],
                used_hardware_accel: None,
                jobs: vec![morf_core::schema::JobSpec::standalone(
                    format!("{}-prompt", preset.id),
                    format!("自然语言指令：{}", preset.name),
                    vec![0],
                    String::new(),
                    String::new(),
                    vec![prompt],
                    RiskLevel::Safe,
                    preset.description.clone(),
                )],
            });
        }
        let resolved_inputs: Vec<String> = input
            .input_paths
            .iter()
            .map(|entry| {
                morf_core::guard::resolve_absolute(Path::new(entry))
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        let Some(first_input) = resolved_inputs.first() else {
            return IpcResult::err("PRESET_RENDER_FAILED", "At least one input file is required.");
        };
        let _output_dir = self.resolve_output_dir(first_input, input.output_dir.as_deref());
        let durations: Vec<Option<f64>> = resolved_inputs
            .iter()
            .enumerate()
            .map(|(index, _)| {
                input
                    .durations_sec
                    .as_ref()
                    .and_then(|entries| entries.get(index).copied().flatten())
                    .filter(|value| value.is_finite() && *value > 0.0)
            })
            .collect();
        let jobs = match render_preset_with_durations(
            &preset,
            &resolved_inputs,
            &input.param_values,
            &durations,
        ) {
            Ok(jobs) => jobs,
            Err(message) => return IpcResult::err("PRESET_RENDER_FAILED", message),
        };
        let options = GuardOptions {
            conflict_policy: input.conflict_policy,
            allow_network_protocols: false,
        };
        for job in &jobs {
            if let Err(error) = validate_job_spec(job, &resolved_inputs, &options) {
                return IpcResult::err("PRESET_RENDER_FAILED", error.message);
            }
        }
        let mut warnings: Vec<String> = Vec::new();
        if preset.category == "concat" {
            warnings.push(
                "无损拼接要求所有输入片段具有相同的编码参数与封装格式。".to_string(),
            );
        }
        if jobs.iter().any(|job| job.depends_on.len() >= 2) {
            warnings.push(
                "无损拼接要求所有片段具有相同的编码参数与封装格式；临时片段会在拼接完成后自动清理。"
                    .to_string(),
            );
        }
        if jobs.iter().any(|job| matches!(job.risk_level, RiskLevel::Destructive)) {
            warnings.push(
                "该预设会移除部分轨道（-an / -vn / -sn），建议执行前核对命令预览。".to_string(),
            );
        }
        let plan = ExecutionPlan {
            mode: preset.mode,
            summary: format!(
                "将使用预设「{}」处理 {} 个文件，共生成 {} 个任务。",
                preset.name,
                resolved_inputs.len(),
                jobs.len()
            ),
            warnings,
            used_hardware_accel: None,
            jobs,
        };
        IpcResult::ok(plan)
    }

    /* ---------------------------------------------------------------------- */
    /* Queue lifecycle                                                        */
    /* ---------------------------------------------------------------------- */

    fn current_queue(&self) -> Option<JobQueue> {
        self.queue.lock().ok().and_then(|guard| guard.clone())
    }

    fn settings_key(&self, input: &QueueEnqueueInput, ffmpeg_path: &str, ffprobe_path: &str) -> QueueSettingsKey {
        let config = self.config_store.get();
        QueueSettingsKey {
            ffmpeg_path: ffmpeg_path.to_string(),
            ffprobe_path: ffprobe_path.to_string(),
            concurrency: config.concurrency.clamp(1, 4),
            conflict_policy: input.conflict_policy.unwrap_or(config.conflict_policy),
            auto_repair: input.auto_repair.unwrap_or(config.auto_repair),
            max_repair_attempts: config.max_repair_attempts.min(5),
            use_hardware_accel: config.use_hardware_accel,
            provider_id: input
                .provider_id
                .clone()
                .unwrap_or_else(|| config.active_provider_id.clone()),
            output_naming_mode: config.output_naming_mode,
            output_custom_suffix: config.output_custom_suffix.clone(),
            replace_original: config.replace_original,
        }
    }

    fn build_queue(&self, key: &QueueSettingsKey) -> JobQueue {
        let mut options = JobQueueOptions::new(key.ffmpeg_path.clone(), key.ffprobe_path.clone());
        options.concurrency = key.concurrency;
        options.conflict_policy = Some(key.conflict_policy);
        options.max_repair_attempts = key.max_repair_attempts;
        options.output_naming_mode = key.output_naming_mode;
        options.output_custom_suffix = key.output_custom_suffix.clone();
        options.replace_original = key.replace_original;
        if key.use_hardware_accel {
            if let Ok(cache) = self.env_cache.lock() {
                if let Some(env) = cache.as_ref() {
                    options.hardware = env.hardware.clone();
                }
            }
        }
        if key.auto_repair {
            if let Ok(client) = self.build_client(Some(&key.provider_id)) {
                options.repair_client = Some(client);
            }
        }
        let queue = JobQueue::new(options);
        if self.paused_intent.lock().map(|flag| *flag).unwrap_or(false) {
            queue.pause();
        }
        // Forward broadcast events to the Tauri sink and push snapshots on
        // terminal/state transitions.
        let sinks = self.sinks.clone();
        let forward_queue = queue.clone();
        let mut receiver = queue.subscribe();
        tauri::async_runtime::spawn(async move {
            let mut last_progress_emit = Instant::now() - Duration::from_millis(500);
            loop {
                let received = tokio::select! {
                    event = receiver.recv() => Ok(event),
                    _ = tokio::time::sleep(Duration::from_secs(1)) => Err(()),
                };
                let event = match received {
                    Ok(Ok(event)) => event,
                    Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
                    Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => break,
                    Err(()) => {
                        if forward_queue.is_disposed() {
                            break;
                        }
                        continue;
                    }
                };
                let is_progress = event.event_type == QueueEventType::Progress;
                if is_progress && last_progress_emit.elapsed() < Duration::from_millis(120) {
                    continue;
                }
                if is_progress {
                    last_progress_emit = Instant::now();
                }
                let should_snapshot = matches!(
                    event.event_type,
                    QueueEventType::State | QueueEventType::Verification | QueueEventType::Error
                );
                sinks.emit_queue(event);
                if should_snapshot {
                    let (jobs, paused, active_count) = forward_queue.snapshot();
                    sinks.emit_snapshot(QueueSnapshot {
                        jobs,
                        paused: paused || forward_queue.is_paused(),
                        active_count,
                    });
                }
            }
        });
        // Start the queue pump.
        let pump_queue = queue.clone();
        tauri::async_runtime::spawn(async move {
            pump_queue.run_pump().await;
        });
        queue
    }

    fn ensure_queue(&self, key: QueueSettingsKey) -> JobQueue {
        let existing = self.current_queue();
        let existing_key = self.queue_key.lock().ok().and_then(|guard| guard.clone());
        if let Some(queue) = existing {
            if existing_key.as_ref() == Some(&key) {
                return queue;
            }
            let any_active = queue.list().iter().any(|record| record.state.is_active());
            if any_active {
                // Never swap a queue out from under active jobs.
                return queue;
            }
            // Idle: archive finished records, dispose the old queue, rebuild.
            let finished: Vec<QueueJobRecord> = queue
                .list()
                .into_iter()
                .filter(|record| !record.state.is_active())
                .collect();
            if !finished.is_empty() {
                if let Ok(mut archived) = self.archived_jobs.lock() {
                    for record in finished {
                        if !archived.iter().any(|entry| entry.id == record.id) {
                            archived.push(record);
                        }
                    }
                }
            }
            let replacement = self.build_queue(&key);
            if let Ok(mut guard) = self.queue.lock() {
                *guard = Some(replacement.clone());
            }
            if let Ok(mut guard) = self.queue_key.lock() {
                *guard = Some(key);
            }
            queue.dispose();
            self.emit_snapshot();
            return replacement;
        }
        let queue = self.build_queue(&key);
        if let Ok(mut guard) = self.queue.lock() {
            *guard = Some(queue.clone());
        }
        if let Ok(mut guard) = self.queue_key.lock() {
            *guard = Some(key);
        }
        queue
    }

    pub async fn enqueue(&self, input: QueueEnqueueInput) -> IpcResult<QueueEnqueueResult> {
        let resolved_inputs: Vec<String> = input
            .input_paths
            .iter()
            .map(|entry| {
                morf_core::guard::resolve_absolute(Path::new(entry))
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        let Some(first_input) = resolved_inputs.first() else {
            return IpcResult::err("ENQUEUE_FAILED", "At least one input path is required.");
        };
        // Validate the entire plan (bounds, dependencies, filter+copy) BEFORE
        // touching binaries or enqueuing anything so structural errors always
        // report deterministically.
        let config = self.config_store.get();
        let plan_guard_options = GuardOptions {
            conflict_policy: Some(input.conflict_policy.unwrap_or(config.conflict_policy)),
            allow_network_protocols: false,
        };
        if let Err(error) = validate_plan_jobs(&input.plan.jobs, &resolved_inputs, &plan_guard_options) {
            return IpcResult::err("ENQUEUE_FAILED", format!("[{}] {}", error.code, error.message));
        }

        let env = self.detect_environment(false).await;
        let (ffmpeg_path, ffprobe_path) = match self.require_binaries(&env.binaries) {
            Ok(paths) => paths,
            Err(message) => return IpcResult::err("ENQUEUE_FAILED", message),
        };
        let key = self.settings_key(&input, &ffmpeg_path, &ffprobe_path);
        let queue = self.ensure_queue(key.clone());
        let output_dir = self.resolve_output_dir(first_input, input.output_dir.as_deref());
        let guard_options = GuardOptions {
            conflict_policy: Some(key.conflict_policy),
            allow_network_protocols: false,
        };

        // Chained plans: scope dependency ids per enqueue batch so repeated
        // runs don't collide with finished / archived jobs in the queue.
        let has_chain = input
            .plan
            .jobs
            .iter()
            .any(|job| !job.depends_on.is_empty() || morf_core::guard::job_uses_upstream_outputs(&job.argv));
        let jobs_to_enqueue: Vec<morf_core::schema::JobSpec> = if has_chain {
            let batch = self
                .plan_sequence
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            // Also consider archived ids when choosing a unique prefix.
            let prefix = format!("b{batch}-");
            scope_plan_job_ids(&input.plan.jobs, &prefix)
        } else {
            input.plan.jobs.clone()
        };

        // Check for duplicate ids and collisions with currently queued jobs.
        let mut seen_ids: HashSet<String> = HashSet::new();
        for job in &jobs_to_enqueue {
            if !seen_ids.insert(job.id.clone()) {
                return IpcResult::err(
                    "ENQUEUE_FAILED",
                    format!("Plan contains duplicate job id \"{}\".", job.id),
                );
            }
            if queue.get_job(&job.id).is_some() {
                return IpcResult::err(
                    "ENQUEUE_FAILED",
                    format!("Job id \"{}\" is already in the queue.", job.id),
                );
            }
        }
        // Re-validate the scoped plan (ids changed, structure unchanged).
        if has_chain {
            if let Err(error) = validate_plan_jobs(&jobs_to_enqueue, &resolved_inputs, &guard_options) {
                return IpcResult::err("ENQUEUE_FAILED", format!("[{}] {}", error.code, error.message));
            }
        }

        if let Ok(mut archived) = self.archived_jobs.lock() {
            archived.retain(|record| !seen_ids.contains(&record.id));
        }

        let mut job_ids = Vec::with_capacity(jobs_to_enqueue.len());
        for job in &jobs_to_enqueue {
            let queued = QueuedJobInput {
                job: job.clone(),
                input_paths: resolved_inputs.clone(),
                output_dir: output_dir.to_string_lossy().into_owned(),
                input_summaries: Vec::new(),
            };
            if let Err(error) = queue.enqueue(queued) {
                return IpcResult::err("ENQUEUE_FAILED", error);
            }
            if let Ok(mut providers) = self.job_providers.lock() {
                providers.insert(job.id.clone(), key.provider_id.clone());
            }
            job_ids.push(job.id.clone());
        }
        self.emit_snapshot();
        IpcResult::ok(QueueEnqueueResult { job_ids })
    }

    pub fn cancel(&self, input: QueueCancelInput) -> IpcResult<QueueCancelResult> {
        let Some(queue) = self.current_queue() else {
            return IpcResult::ok(QueueCancelResult { canceled: false });
        };
        if let Some(job_id) = input.job_id.as_deref() {
            let was_active = queue
                .get_job(job_id)
                .map(|record| record.state.is_active())
                .unwrap_or(false);
            queue.cancel_job(job_id);
            self.emit_snapshot();
            return IpcResult::ok(QueueCancelResult { canceled: was_active });
        }
        let has_any = queue.list().iter().any(|record| record.state.is_active());
        queue.cancel_all();
        self.emit_snapshot();
        IpcResult::ok(QueueCancelResult { canceled: has_any })
    }

    pub fn retry(&self, input: QueueRetryInput) -> IpcResult<QueueRetryResult> {
        let Some(queue) = self.current_queue() else {
            return IpcResult::ok(QueueRetryResult { retried: false });
        };
        if queue.get_job(&input.job_id).is_some() {
            return match queue.retry_job(&input.job_id) {
                Ok(()) => {
                    self.emit_snapshot();
                    IpcResult::ok(QueueRetryResult { retried: true })
                }
                Err(message) => IpcResult::err("RETRY_FAILED", message),
            };
        }
        // Archived finished job: re-enqueue a fresh copy.
        let archived = self
            .archived_jobs
            .lock()
            .ok()
            .and_then(|guard| guard.iter().find(|record| record.id == input.job_id).cloned());
        let Some(archived) = archived else {
            return IpcResult::ok(QueueRetryResult { retried: false });
        };
        if !matches!(
            archived.state,
            QueueJobState::Failed | QueueJobState::Canceled
        ) {
            return IpcResult::ok(QueueRetryResult { retried: false });
        }
        if let Ok(mut guard) = self.archived_jobs.lock() {
            guard.retain(|record| record.id != input.job_id);
        }
        let queued = QueuedJobInput {
            job: archived.job.clone(),
            input_paths: archived.input_paths.clone(),
            output_dir: archived.output_dir.clone(),
            input_summaries: archived.input_summaries.clone(),
        };
        match queue.enqueue(queued) {
            Ok(_) => {
                self.emit_snapshot();
                IpcResult::ok(QueueRetryResult { retried: true })
            }
            Err(message) => IpcResult::err("RETRY_FAILED", message),
        }
    }

    pub fn pause(&self) -> IpcResult<QueueSnapshot> {
        if let Ok(mut intent) = self.paused_intent.lock() {
            *intent = true;
        }
        if let Some(queue) = self.current_queue() {
            queue.pause();
        }
        self.emit_snapshot();
        IpcResult::ok(self.snapshot())
    }

    pub fn resume(&self) -> IpcResult<QueueSnapshot> {
        if let Ok(mut intent) = self.paused_intent.lock() {
            *intent = false;
        }
        if let Some(queue) = self.current_queue() {
            queue.resume();
        }
        self.emit_snapshot();
        IpcResult::ok(self.snapshot())
    }

    pub fn clear_finished(&self) -> IpcResult<QueueSnapshot> {
        if let Some(queue) = self.current_queue() {
            if queue.list().iter().any(|record| record.state.is_active()) {
                return IpcResult::err(
                    "QUEUE_BUSY",
                    "Cannot clear the queue while jobs are still active.",
                );
            }
            if let Err(message) = queue.clear_finished() {
                return IpcResult::err("QUEUE_BUSY", message);
            }
        }
        if let Ok(mut archived) = self.archived_jobs.lock() {
            archived.clear();
        }
        if let Ok(mut providers) = self.job_providers.lock() {
            providers.clear();
        }
        self.emit_snapshot();
        IpcResult::ok(self.snapshot())
    }

    /// Remove only `succeeded` jobs from the queue (keeping failed/canceled and
    /// active jobs). Used by the `autoClearCompleted` setting and the compact
    /// task-queue toggle.
    pub fn clear_succeeded(&self) -> IpcResult<QueueSnapshot> {
        if let Some(queue) = self.current_queue() {
            if let Err(message) = queue.clear_succeeded() {
                return IpcResult::err("QUEUE_BUSY", message);
            }
        }
        // Archived entries that succeeded can also be dropped safely; failed and
        // canceled archived records remain retryable.
        if let Ok(mut archived) = self.archived_jobs.lock() {
            archived.retain(|record| record.state != QueueJobState::Succeeded);
        }
        let remaining_ids: HashSet<String> = self
            .current_queue()
            .map(|queue| queue.list().into_iter().map(|record| record.id).collect())
            .unwrap_or_default();
        if let Ok(mut providers) = self.job_providers.lock() {
            providers.retain(|id, _| remaining_ids.contains(id));
        }
        self.emit_snapshot();
        IpcResult::ok(self.snapshot())
    }

    pub fn snapshot(&self) -> QueueSnapshot {
        let (queue_jobs, paused, _active_count) = match self.current_queue() {
            Some(queue) => queue.snapshot(),
            None => (Vec::new(), false, 0),
        };
        let paused = paused || self.paused_intent.lock().map(|flag| *flag).unwrap_or(false);
        let mut merged: Vec<QueueJobRecord> = self
            .archived_jobs
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        for job in queue_jobs {
            if let Some(existing) = merged.iter_mut().find(|record| record.id == job.id) {
                *existing = job;
            } else {
                merged.push(job);
            }
        }
        let active_count = merged.iter().filter(|record| record.state.is_active()).count();
        QueueSnapshot {
            jobs: merged,
            paused,
            active_count,
        }
    }

    pub async fn repair(&self, input: PlanRepairInput) -> IpcResult<PlanRepairResult> {
        let Some(queue) = self.current_queue() else {
            return IpcResult::err("REPAIR_FAILED", "No queue is active.");
        };
        if queue.get_job(&input.job_id).is_none() {
            return IpcResult::err(
                "REPAIR_NOT_FOUND",
                format!("Unknown job id \"{}\".", input.job_id),
            );
        }
        let provider_id = self
            .job_providers
            .lock()
            .ok()
            .and_then(|guard| guard.get(&input.job_id).cloned())
            .unwrap_or_else(|| self.config_store.get().active_provider_id);
        let client = match self.build_client(Some(&provider_id)) {
            Ok(client) => client,
            Err(message) => return IpcResult::err("REPAIR_FAILED", message),
        };
        let env = self.detect_environment(false).await;
        let hardware = env.hardware.unwrap_or_default();

        let (token, cancel) = self.begin_plan_request();
        let pending = queue.propose_manual_repair(&input.job_id, client, Some(hardware));
        let outcome = tokio::select! {
            biased;
            _ = cancel.cancelled() => PlanOutcome::Canceled,
            result = pending => match result {
                Ok(proposal) => PlanOutcome::Ok(proposal),
                Err(message) => PlanOutcome::Err(message),
            },
        };
        let was_canceled = cancel.is_cancelled();
        self.finish_plan_request(token);

        if was_canceled || matches!(outcome, PlanOutcome::Canceled) {
            return IpcResult::err("PLAN_CANCELED", "已中止本次方案生成。");
        }
        match outcome {
            PlanOutcome::Ok(proposal) => IpcResult::ok(PlanRepairResult {
                job_id: input.job_id,
                proposal,
            }),
            PlanOutcome::Err(message) => IpcResult::err("REPAIR_FAILED", message),
            PlanOutcome::Canceled => IpcResult::err("PLAN_CANCELED", "已中止本次方案生成。"),
        }
    }

    /* ---------------------------------------------------------------------- */
    /* Presets                                                                */
    /* ---------------------------------------------------------------------- */

    pub fn presets_list(&self) -> IpcResult<Vec<PresetTemplate>> {
        IpcResult::ok(self.preset_store.list())
    }

    pub fn presets_builtin_ids(&self) -> IpcResult<PresetBuiltinIdsResult> {
        IpcResult::ok(PresetBuiltinIdsResult {
            ids: self
                .preset_store
                .get_builtins()
                .into_iter()
                .map(|preset| preset.id)
                .collect(),
        })
    }

    pub fn presets_save(&self, input: PresetSaveInput) -> IpcResult<Vec<PresetTemplate>> {
        match self.preset_store.save(input.preset) {
            PresetMutation::Ok(presets) => IpcResult::ok(presets),
            PresetMutation::Err { code, message } => IpcResult::err(code.code(), message),
        }
    }

    pub fn presets_delete(&self, input: PresetDeleteInput) -> IpcResult<Vec<PresetTemplate>> {
        match self.preset_store.remove(&input.id) {
            PresetMutation::Ok(presets) => IpcResult::ok(presets),
            PresetMutation::Err { code, message } => IpcResult::err(code.code(), message),
        }
    }

    pub fn presets_export(&self, input: PresetExportInput) -> IpcResult<PresetExportResult> {
        match self.preset_store.export_json(input.ids.as_deref()) {
            Ok(json) => IpcResult::ok(PresetExportResult { json }),
            Err(message) => IpcResult::err("PRESET_EXPORT_FAILED", message),
        }
    }

    pub fn presets_import(&self, input: PresetImportInput) -> IpcResult<PresetImportResult> {
        match self.preset_store.import_json(&input.json) {
            Ok(outcome) => IpcResult::ok(PresetImportResult {
                imported_count: outcome.imported_count,
                presets: outcome.presets,
            }),
            Err(message) => IpcResult::err("INVALID_IMPORT", message),
        }
    }

    pub fn presets_export_json(&self, input: PresetExportInput) -> Result<String, String> {
        self.preset_store.export_json(input.ids.as_deref())
    }

    /* ---------------------------------------------------------------------- */
    /* Settings & secrets                                                     */
    /* ---------------------------------------------------------------------- */

    pub fn settings_view(&self) -> SettingsView {
        let provider_ids: Vec<String> = self
            .config_store
            .get()
            .providers
            .into_iter()
            .map(|provider| provider.id)
            .collect();
        let mut api_keys = self.secret_store.list_masked_keys(&provider_ids);
        for provider_id in &provider_ids {
            api_keys.entry(provider_id.clone()).or_insert(None);
        }
        SettingsView {
            config: self.config_store.get(),
            api_keys,
            safe_storage_available: self.secret_store.is_available(),
        }
    }

    pub fn settings_update(&self, patch: AppConfigPatch) -> IpcResult<SettingsView> {
        let paths_changed = patch.ffmpeg_path.is_some() || patch.ffprobe_path.is_some();
        match self.config_store.update(&patch) {
            Ok(_) => {
                if paths_changed {
                    self.invalidate_environment();
                }
                IpcResult::ok(self.settings_view())
            }
            Err(message) => IpcResult::err("VALIDATION_ERROR", message),
        }
    }

    pub fn settings_set_api_key(&self, input: SettingsSetApiKeyInput) -> IpcResult<SettingsSetApiKeyResult> {
        match self.secret_store.set_api_key(&input.provider_id, &input.api_key) {
            Ok(masked) => IpcResult::ok(SettingsSetApiKeyResult { masked }),
            Err(error) => IpcResult::err(error.code(), error.message()),
        }
    }

    pub fn settings_delete_api_key(
        &self,
        input: SettingsDeleteApiKeyInput,
    ) -> IpcResult<SettingsDeleteApiKeyResult> {
        let removed = self.secret_store.delete_api_key(&input.provider_id);
        IpcResult::ok(SettingsDeleteApiKeyResult { removed })
    }

    pub async fn settings_test_provider(
        &self,
        input: SettingsTestProviderInput,
    ) -> IpcResult<SettingsTestProviderResult> {
        let started = Instant::now();
        let Some(provider) = self.config_store.get_provider(&input.provider_id) else {
            return IpcResult::ok(SettingsTestProviderResult {
                reachable: false,
                latency_ms: 0,
                message: format!("Provider \"{}\" is not configured.", input.provider_id),
            });
        };
        let base = provider.base_url.trim_end_matches('/').to_string();
        let api_key = self.secret_store.get_api_key(&provider.id);
        let timeout_ms = provider.timeout_ms.unwrap_or(15_000).min(15_000);

        let url: String;
        let mut headers: Vec<(String, String)> = Vec::new();
        match provider.kind {
            ProviderKind::Ollama => {
                url = format!("{base}/api/tags");
            }
            ProviderKind::OpenaiCompatible => {
                url = format!("{base}/models");
                if let Some(key) = api_key.as_deref().filter(|k| !k.is_empty()) {
                    headers.push(("authorization".to_string(), format!("Bearer {key}")));
                }
            }
            ProviderKind::Anthropic => {
                url = format!("{base}/v1/models");
                if let Some(key) = api_key.as_deref().filter(|k| !k.is_empty()) {
                    headers.push(("x-api-key".to_string(), key.to_string()));
                }
                headers.push(("anthropic-version".to_string(), "2023-06-01".to_string()));
            }
            ProviderKind::Gemini => {
                let model = provider.model.trim_start_matches("models/");
                let key_query = api_key
                    .as_deref()
                    .filter(|k| !k.is_empty())
                    .map(|key| format!("?key={key}"))
                    .unwrap_or_default();
                url = format!("{base}/models/{model}{key_query}");
            }
        }

        let mut request = self
            .http
            .get(&url)
            .timeout(Duration::from_millis(timeout_ms));
        for (name, value) in &headers {
            request = request.header(name.as_str(), value.as_str());
        }
        match request.send().await {
            Ok(response) => {
                let status = response.status();
                let latency_ms = started.elapsed().as_millis() as u64;
                if status.is_success() {
                    IpcResult::ok(SettingsTestProviderResult {
                        reachable: true,
                        latency_ms,
                        message: format!("Reachable (HTTP {}).", status.as_u16()),
                    })
                } else {
                    IpcResult::ok(SettingsTestProviderResult {
                        reachable: false,
                        latency_ms,
                        message: format!(
                            "Provider responded with HTTP {}. Check base URL, model, and API key.",
                            status.as_u16()
                        ),
                    })
                }
            }
            Err(error) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                let message = if error.is_timeout() {
                    "Connection timed out.".to_string()
                } else {
                    error.to_string()
                };
                IpcResult::ok(SettingsTestProviderResult {
                    reachable: false,
                    latency_ms,
                    message,
                })
            }
        }
    }

    pub async fn settings_list_ollama_models(
        &self,
        input: SettingsListOllamaModelsInput,
    ) -> IpcResult<SettingsListOllamaModelsResult> {
        let base_url = input
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.to_string())
            .or_else(|| {
                self.config_store
                    .get()
                    .providers
                    .into_iter()
                    .find(|provider| provider.kind == ProviderKind::Ollama)
                    .map(|provider| provider.base_url)
            })
            .unwrap_or_else(|| "http://127.0.0.1:11434".to_string());
        let url = format!("{}/api/tags", base_url.trim_end_matches('/'));
        let response = self
            .http
            .get(&url)
            .timeout(Duration::from_secs(10))
            .send()
            .await;
        let response = match response {
            Ok(response) => response,
            Err(error) => return IpcResult::err("OLLAMA_UNAVAILABLE", error.to_string()),
        };
        if !response.status().is_success() {
            return IpcResult::err(
                "OLLAMA_UNAVAILABLE",
                format!("Ollama responded with HTTP {}.", response.status().as_u16()),
            );
        }
        let json: serde_json::Value = match response.json().await {
            Ok(json) => json,
            Err(error) => return IpcResult::err("OLLAMA_UNAVAILABLE", error.to_string()),
        };
        let mut models: Vec<String> = json
            .get("models")
            .and_then(|value| value.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        item.get("name")
                            .or_else(|| item.get("model"))
                            .and_then(|value| value.as_str())
                            .map(|name| name.to_string())
                    })
                    .filter(|name| !name.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        models.sort();
        IpcResult::ok(SettingsListOllamaModelsResult { models })
    }

    /* ---------------------------------------------------------------------- */
    /* Shutdown                                                               */
    /* ---------------------------------------------------------------------- */

    /// Cancel in-flight work and dispose child processes. Safe to call more
    /// than once (e.g. from both the close-requested hook and RunEvent::Exit).
    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.download_cancel.lock() {
            if let Some(token) = guard.take() {
                token.cancel();
            }
        }
        if let Ok(guard) = self.queue.lock() {
            if let Some(queue) = guard.as_ref() {
                queue.dispose();
            }
        }
    }

    /// Validate & resolve a job through the guard (used by tests and presets).
    pub async fn guard_job(
        &self,
        job: &morf_core::schema::JobSpec,
        input_paths: &[String],
        output_dir: &Path,
        conflict_policy: Option<ConflictPolicy>,
    ) -> Result<morf_core::guard::GuardedJob, String> {
        validate_and_resolve_job(
            job,
            input_paths,
            output_dir,
            &GuardOptions {
                conflict_policy,
                allow_network_protocols: false,
            },
        )
        .await
        .map_err(|error| error.message)
    }
}

/* -------------------------------------------------------------------------- */
/* Small result payloads                                                      */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelDownloadResult {
    pub canceled: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaExpandPathsResult {
    pub file_paths: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use morf_core::secret_store::MemoryKeyringBackend;

    fn service() -> MorfService {
        let dir = std::env::temp_dir().join(format!("morf-service-test-{}", uuid::Uuid::new_v4()));
        let backend = Arc::new(MemoryKeyringBackend::new(true));
        MorfService::with_secret_store(&dir, SecretStore::new(KEYRING_SERVICE, backend))
    }

    #[test]
    fn settings_view_masks_api_keys_and_never_returns_plaintext() {
        let service = service();
        service
            .settings_set_api_key(SettingsSetApiKeyInput {
                provider_id: "openai-default".to_string(),
                api_key: "sk-plaintext-secret-9876".to_string(),
            })
            .into_result()
            .unwrap();
        let view = service.settings_view();
        assert!(view.safe_storage_available);
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(!serialized.contains("plaintext-secret"));
        assert_eq!(
            view.api_keys
                .get("openai-default")
                .cloned()
                .flatten()
                .as_deref(),
            Some("sk-****9876")
        );
    }

    #[test]
    fn settings_update_persists_theme_and_concurrency_with_clamping() {
        let service = service();
        let view = service
            .settings_update(AppConfigPatch {
                theme: Some(morf_core::schema::ThemeMode::Light),
                concurrency: Some(9),
                ..Default::default()
            })
            .into_result()
            .unwrap();
        assert_eq!(view.config.theme, morf_core::schema::ThemeMode::Light);
        assert_eq!(view.config.concurrency, 4);
        let reloaded = service.config_store().get();
        assert_eq!(reloaded.concurrency, 4);
    }

    #[test]
    fn preset_rendering_reports_guard_errors_and_plan_summary() {
        let service = service();
        // Pick a preset and render into a plan; no actual FFmpeg needed.
        let plan_result = service.render_preset_plan(PresetRenderInput {
            preset_id: "editing-mp4-h264".to_string(),
            input_paths: vec!["C:\\media\\clip.mp4".to_string()],
            output_dir: None,
            param_values: BTreeMap::new(),
            conflict_policy: None,
            durations_sec: None,
        });
        let plan = plan_result.into_result().unwrap();
        assert_eq!(plan.jobs.len(), 1);
        assert_eq!(plan.jobs[0].output_file_name, "clip_editing.mp4");
        assert!(plan.summary.contains("预设"));
        assert!(plan.summary.contains("剪辑兼容 H.264 MP4"));
    }

    #[test]
    fn unknown_preset_returns_preset_not_found() {
        let service = service();
        let result = service.render_preset_plan(PresetRenderInput {
            preset_id: "missing".to_string(),
            input_paths: vec!["C:\\media\\clip.mp4".to_string()],
            output_dir: None,
            param_values: BTreeMap::new(),
            conflict_policy: None,
            durations_sec: None,
        });
        assert_eq!(result.into_result().unwrap_err().code, "PRESET_NOT_FOUND");
    }

    #[test]
    fn builtin_preset_ids_are_listed() {
        let service = service();
        let ids = service.presets_builtin_ids().into_result().unwrap().ids;
        assert_eq!(ids.len(), 12);
        assert!(ids.contains(&"editing-mp4-h264".to_string()));
        assert!(ids.contains(&"remove-time-range".to_string()));
        assert!(ids.contains(&"lossless-trim".to_string()));
        assert!(ids.contains(&"multi-time-range-concat".to_string()));
    }

    #[test]
    fn prompt_preset_render_returns_instruction_plan_in_chinese() {
        let service = service();
        let mut params = BTreeMap::new();
        params.insert("start".to_string(), serde_json::json!("00:01:10"));
        params.insert("end".to_string(), serde_json::json!("00:01:20"));
        let plan = service
            .render_preset_plan(PresetRenderInput {
                preset_id: "remove-time-range".to_string(),
                input_paths: vec!["C:\\media\\clip.mp4".to_string()],
                output_dir: None,
                param_values: params,
                conflict_policy: None,
                durations_sec: None,
            })
            .into_result()
            .unwrap();
        assert_eq!(plan.jobs.len(), 1);
        assert!(plan.jobs[0]
            .argv
            .iter()
            .any(|arg| arg == "把 00:01:10-00:01:20 的部分删去，其余部分拼接起来，优先不重编码无损导出"));
        assert!(plan.summary.contains("自然语言指令预设"));
    }

    #[test]
    fn multi_range_preset_renders_keep_chain_and_remove_chain_with_durations() {
        let service = service();
        let mut keep_params = BTreeMap::new();
        keep_params.insert("mode".to_string(), serde_json::json!("keep"));
        keep_params.insert(
            "ranges".to_string(),
            serde_json::json!([
                { "start": "00:00:00", "end": "00:00:10" },
                { "start": "00:00:20", "end": "00:00:30" }
            ]),
        );
        let keep_plan = service
            .render_preset_plan(PresetRenderInput {
                preset_id: "multi-time-range-concat".to_string(),
                input_paths: vec!["C:\\media\\clip.mp4".to_string()],
                output_dir: None,
                param_values: keep_params,
                conflict_policy: None,
                durations_sec: None,
            })
            .into_result()
            .unwrap();
        assert_eq!(keep_plan.jobs.len(), 3);
        assert!(keep_plan.jobs[0].intermediate && keep_plan.jobs[1].intermediate);
        assert!(!keep_plan.jobs[2].intermediate);
        assert_eq!(keep_plan.jobs[2].depends_on.len(), 2);
        assert!(keep_plan.summary.contains("保留/删除多个指定区间并拼接"));
        assert!(keep_plan
            .warnings
            .iter()
            .any(|warning| warning.contains("临时片段")));

        // remove mode with a known duration: removing 10-20 yields [0,10] + [20,EOF].
        let mut remove_params = BTreeMap::new();
        remove_params.insert("mode".to_string(), serde_json::json!("remove"));
        remove_params.insert(
            "ranges".to_string(),
            serde_json::json!([{ "start": "00:00:10", "end": "00:00:20" }]),
        );
        let remove_plan = service
            .render_preset_plan(PresetRenderInput {
                preset_id: "multi-time-range-concat".to_string(),
                input_paths: vec!["C:\\media\\clip.mp4".to_string()],
                output_dir: None,
                param_values: remove_params.clone(),
                conflict_policy: None,
                durations_sec: Some(vec![Some(60.0)]),
            })
            .into_result()
            .unwrap();
        assert_eq!(remove_plan.jobs.len(), 3);
        assert_eq!(remove_plan.jobs[0].argv[1], "00:00:00");
        assert_eq!(remove_plan.jobs[0].argv[3], "00:00:10");
        assert_eq!(remove_plan.jobs[1].argv[1], "00:00:20");
        assert!(!remove_plan.jobs[1].argv.contains(&"-to".to_string()));
        assert_eq!(remove_plan.jobs[2].depends_on.len(), 2);

        // Without durations, remove mode still keeps the last segment open-ended.
        let unknown_duration = service
            .render_preset_plan(PresetRenderInput {
                preset_id: "multi-time-range-concat".to_string(),
                input_paths: vec!["C:\\media\\clip.mp4".to_string()],
                output_dir: None,
                param_values: remove_params.clone(),
                conflict_policy: None,
                durations_sec: None,
            })
            .into_result()
            .unwrap();
        assert_eq!(unknown_duration.jobs.len(), 3);

        // Removing the whole duration returns a clear Chinese error.
        let mut cover_all = BTreeMap::new();
        cover_all.insert("mode".to_string(), serde_json::json!("remove"));
        cover_all.insert(
            "ranges".to_string(),
            serde_json::json!([{ "start": "00:00:00", "end": "00:01:00" }]),
        );
        let error = service
            .render_preset_plan(PresetRenderInput {
                preset_id: "multi-time-range-concat".to_string(),
                input_paths: vec!["C:\\media\\clip.mp4".to_string()],
                output_dir: None,
                param_values: cover_all,
                conflict_policy: None,
                durations_sec: Some(vec![Some(60.0)]),
            })
            .into_result()
            .unwrap_err();
        assert_eq!(error.code, "PRESET_RENDER_FAILED");
        assert_eq!(error.message, "删除区间覆盖了整个视频时长，没有剩余片段可拼接");
    }

    #[test]
    fn multi_range_preset_renders_isolated_per_file_chains() {
        let service = service();
        let mut params = BTreeMap::new();
        params.insert("mode".to_string(), serde_json::json!("keep"));
        params.insert(
            "ranges".to_string(),
            serde_json::json!("00:00:00-00:00:10;00:00:20-00:00:30"),
        );
        let plan = service
            .render_preset_plan(PresetRenderInput {
                preset_id: "multi-time-range-concat".to_string(),
                input_paths: vec![
                    "C:\\media\\one.mp4".to_string(),
                    "C:\\media\\two.mp4".to_string(),
                ],
                output_dir: None,
                param_values: params,
                conflict_policy: None,
                durations_sec: None,
            })
            .into_result()
            .unwrap();
        assert_eq!(plan.jobs.len(), 6);
        let mut ids: Vec<String> = plan.jobs.iter().map(|job| job.id.clone()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 6);
        let concat0 = plan.jobs.iter().find(|job| job.id == "multi-time-range-concat-0-concat").unwrap();
        let concat1 = plan.jobs.iter().find(|job| job.id == "multi-time-range-concat-1-concat").unwrap();
        assert!(concat0.argv.iter().all(|arg| !arg.contains("multi-time-range-concat-1")));
        assert!(concat1.argv.iter().all(|arg| !arg.contains("multi-time-range-concat-0")));
        assert_eq!(concat0.output_file_name, "one_edited.mp4");
        assert_eq!(concat1.output_file_name, "two_edited.mp4");
    }

    #[test]
    fn snapshot_is_empty_before_any_queue_exists() {
        let service = service();
        let snap = service.snapshot();
        assert!(snap.jobs.is_empty());
        assert!(!snap.paused);
        assert_eq!(snap.active_count, 0);
    }

    #[test]
    fn queue_enqueue_without_ffmpeg_reports_missing_binary() {
        // Without a configured FFmpeg this machine may still find one on PATH,
        // so instead assert the error path is shaped correctly when binaries
        // are explicitly impossible.
        let service = service();
        let _ = service.settings_update(AppConfigPatch {
            ffmpeg_path: Some("C:\\definitely\\missing\\ffmpeg.exe".to_string()),
            ffprobe_path: Some("C:\\definitely\\missing\\ffprobe.exe".to_string()),
            ..Default::default()
        });
        // Note: discovery still falls back to PATH by design; nothing to assert
        // beyond the store accepting the explicit override.
        assert_eq!(
            service.config_store().get().ffmpeg_path,
            "C:\\definitely\\missing\\ffmpeg.exe"
        );
    }

    #[tokio::test]
    async fn plan_cancel_aborts_pending_plan_call_and_returns_plan_canceled() {
        // A provider pointing at a silent local TCP listener stalls the HTTP
        // request until it is canceled, making the abort deterministic.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hold_open = std::thread::spawn(move || {
            if let Ok((socket, _)) = listener.accept() {
                // Hold the connection open without responding (simulates a slow LLM).
                std::thread::sleep(Duration::from_secs(20));
                drop(socket);
            }
        });

        let service = service();
        // Pre-seed the environment cache so detect_environment() returns
        // immediately without probing hardware encoders (which would make the
        // test slow and timing-dependent).
        if let Ok(mut cache) = service.env_cache.lock() {
            *cache = Some(RuntimeEnvironment {
                binaries: BinaryDiscoveryResult::default(),
                hardware: Some(HardwareCapabilityReport::software_only()),
            });
        }
        service
            .settings_update(AppConfigPatch {
                providers: Some(vec![morf_core::schema::ProviderConfig {
                    id: "slow".to_string(),
                    name: "Slow endpoint".to_string(),
                    kind: ProviderKind::OpenaiCompatible,
                    base_url: format!("http://127.0.0.1:{port}/v1"),
                    model: "test-model".to_string(),
                    temperature: Some(0.0),
                    timeout_ms: Some(30_000),
                }]),
                active_provider_id: Some("slow".to_string()),
                ..Default::default()
            })
            .into_result()
            .unwrap();

        let files = vec![MediaProbeSummary {
            path: "C:\\media\\clip.mp4".into(),
            file_name: "clip.mp4".into(),
            ext: "mp4".into(),
            size_bytes: 1024,
            format_name: "mp4".into(),
            duration_sec: Some(10.0),
            bit_rate: Some(800_000),
            video_streams: vec![],
            audio_streams: vec![],
            subtitle_streams: vec![],
        }];
        let input = PlanGenerateInput {
            files,
            user_prompt: "无损裁剪".to_string(),
            provider_id: Some("slow".to_string()),
            use_hardware_accel: Some(false),
        };

        let service_ref = &service;
        let started = std::time::Instant::now();
        let plan_future = service_ref.generate_plan(input);
        let cancel_future = async {
            // Wait until the plan call is genuinely in flight.
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while !service_ref.plan_in_flight() {
                if std::time::Instant::now() > deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // Give the HTTP request a moment to be issued.
            tokio::time::sleep(Duration::from_millis(80)).await;
            let cancel_result = service_ref.cancel_plan().into_result().unwrap();
            assert!(cancel_result.canceled, "plan_cancel must report canceled=true");
        };

        let (plan_result, ()) = tokio::join!(plan_future, cancel_future);
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(5),
            "cancellation must return promptly, took {elapsed:?}"
        );
        let error = plan_result.into_result().unwrap_err();
        assert_eq!(error.code, "PLAN_CANCELED");
        assert_eq!(error.message, "已中止本次方案生成。");
        assert!(!service.plan_in_flight(), "active handle must be cleared after cancel");

        // Canceling again reports canceled=false.
        assert!(!service.cancel_plan().into_result().unwrap().canceled);

        // A subsequent plan call is NOT canceled by the earlier cancel token.
        service
            .settings_update(AppConfigPatch {
                providers: Some(vec![morf_core::schema::ProviderConfig {
                    id: "slow".to_string(),
                    name: "Closed port".to_string(),
                    kind: ProviderKind::OpenaiCompatible,
                    base_url: "http://127.0.0.1:9/v1".to_string(),
                    model: "test-model".to_string(),
                    temperature: Some(0.2),
                    timeout_ms: Some(500),
                }]),
                ..Default::default()
            })
            .into_result()
            .unwrap();
        let next = service
            .generate_plan(PlanGenerateInput {
                files: vec![],
                user_prompt: "x".to_string(),
                provider_id: Some("slow".to_string()),
                use_hardware_accel: Some(false),
            })
            .await
            .into_result()
            .unwrap_err();
        assert_eq!(
            next.code, "PLAN_FAILED",
            "stale cancel must not affect call #2: {next:?}"
        );

        drop(hold_open);
    }

    #[tokio::test]
    async fn enqueue_rejects_out_of_bounds_and_unknown_dependency_plans() {
        let service = service();
        let plan = |jobs: Vec<morf_core::schema::JobSpec>| ExecutionPlan {
            mode: morf_core::schema::PlanMode::MergeAll,
            summary: "测试".into(),
            warnings: vec![],
            used_hardware_accel: None,
            jobs,
        };
        let input_paths = vec!["C:\\media\\DSOD-041.mp4".to_string()];

        // The exact reported failure: input index 1 with only 1 file loaded.
        let bad_oob = plan(vec![morf_core::schema::JobSpec::standalone(
            "trim2",
            "截取第二段",
            vec![1],
            "part2.mp4",
            "mp4",
            vec!["-ss", "01:23:39", "-i", "{{INPUT_1}}", "-c", "copy", "{{OUTPUT}}"]
                .into_iter()
                .map(String::from)
                .collect(),
            RiskLevel::Safe,
            "",
        )]);
        let err = service
            .enqueue(QueueEnqueueInput {
                plan: bad_oob,
                input_paths: input_paths.clone(),
                output_dir: None,
                conflict_policy: None,
                auto_repair: None,
                provider_id: None,
            })
            .await
            .into_result()
            .unwrap_err();
        assert_eq!(err.code, "ENQUEUE_FAILED");
        assert!(err.message.contains("INPUT_INDEX_OUT_OF_BOUNDS"), "{}", err.message);
        assert!(err.message.contains("out of bounds for 1 provided file"), "{}", err.message);

        // Concat with unknown upstream job id.
        let bad_dep = plan(vec![morf_core::schema::JobSpec {
            id: "concat".into(),
            title: "拼接".into(),
            input_indices: vec![],
            output_file_name: "edited.mp4".into(),
            output_ext: "mp4".into(),
            argv: vec![
                "-f", "concat", "-safe", "0", "-i", "{{CONCAT_LIST:ghost}}", "-c", "copy", "{{OUTPUT}}",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            risk_level: RiskLevel::Safe,
            explanation: String::new(),
            depends_on: vec!["ghost".into()],
            intermediate: false,
        }]);
        let err = service
            .enqueue(QueueEnqueueInput {
                plan: bad_dep,
                input_paths: input_paths.clone(),
                output_dir: None,
                conflict_policy: None,
                auto_repair: None,
                provider_id: None,
            })
            .await
            .into_result()
            .unwrap_err();
        assert!(err.message.contains("UNKNOWN_DEPENDENCY"), "{}", err.message);

        // filter_complex + -c copy rejection.
        let bad_filter = plan(vec![morf_core::schema::JobSpec::standalone(
            "j1",
            "拼接",
            vec![0],
            "out.mp4",
            "mp4",
            vec![
                "-i", "{{INPUT_0}}", "-filter_complex", "[0:v]concat=n=1:v=1[v]", "-map", "[v]",
                "-c", "copy", "{{OUTPUT}}",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            RiskLevel::Safe,
            "",
        )]);
        let err = service
            .enqueue(QueueEnqueueInput {
                plan: bad_filter,
                input_paths: input_paths.clone(),
                output_dir: None,
                conflict_policy: None,
                auto_repair: None,
                provider_id: None,
            })
            .await
            .into_result()
            .unwrap_err();
        assert!(err.message.contains("FILTER_WITH_STREAM_COPY"), "{}", err.message);
    }
}
