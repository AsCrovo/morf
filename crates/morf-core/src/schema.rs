//! Canonical JSON DTO contract shared between `morf-core`, the Tauri host, and
//! the React renderer.
//!
//! Every struct/enum uses `#[serde(rename_all = "camelCase")]` so field names
//! match the TypeScript interfaces in `apps/desktop/src/shared/channels.ts`.

use serde::{Deserialize, Serialize};

/* -------------------------------------------------------------------------- */
/* Result envelope                                                            */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IpcError {
    pub code: String,
    pub message: String,
}

/// Structured IPC result envelope: `{ ok: true, data }` or `{ ok: false, error }`.
///
/// Implemented as an untagged enum so the JSON shape matches the TypeScript
/// discriminated union exactly (`{ ok: true, data: T }` / `{ ok: false, error }`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum IpcResult<T> {
    Ok { ok: bool, data: T },
    Err { ok: bool, error: IpcError },
}

impl<T> IpcResult<T> {
    pub fn ok(data: T) -> Self {
        IpcResult::Ok { ok: true, data }
    }

    pub fn err(code: impl Into<String>, message: impl Into<String>) -> Self {
        IpcResult::Err {
            ok: false,
            error: IpcError {
                code: code.into(),
                message: message.into(),
            },
        }
    }

    /// Convert into a standard `Result` (used by tests and non-IPC callers).
    pub fn into_result(self) -> Result<T, IpcError> {
        match self {
            IpcResult::Ok { data, .. } => Ok(data),
            IpcResult::Err { error, .. } => Err(error),
        }
    }

    pub fn is_ok(&self) -> bool {
        matches!(self, IpcResult::Ok { .. })
    }
}

pub fn ipc_ok<T>(data: T) -> IpcResult<T> {
    IpcResult::ok(data)
}

pub fn ipc_err<T>(code: impl Into<String>, message: impl Into<String>) -> IpcResult<T> {
    IpcResult::err(code, message)
}

/* -------------------------------------------------------------------------- */
/* Media probe                                                                */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VideoStreamInfo {
    pub index: i64,
    pub codec: String,
    pub width: i64,
    pub height: i64,
    pub fps: Option<f64>,
    pub pix_fmt: Option<String>,
    pub bit_depth: Option<i64>,
    pub is_hdr: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioStreamInfo {
    pub index: i64,
    pub codec: String,
    pub channels: Option<i64>,
    pub sample_rate: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleStreamInfo {
    pub index: i64,
    pub codec: String,
    pub is_image_based: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeSummary {
    pub path: String,
    pub file_name: String,
    pub ext: String,
    pub size_bytes: i64,
    pub format_name: String,
    pub duration_sec: Option<f64>,
    pub bit_rate: Option<i64>,
    pub video_streams: Vec<VideoStreamInfo>,
    pub audio_streams: Vec<AudioStreamInfo>,
    pub subtitle_streams: Vec<SubtitleStreamInfo>,
}

/* -------------------------------------------------------------------------- */
/* Hardware capabilities                                                      */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum HardwareVendor {
    Amd,
    Nvidia,
    Intel,
    Apple,
    Vaapi,
}

impl HardwareVendor {
    pub fn as_str(&self) -> &'static str {
        match self {
            HardwareVendor::Amd => "amd",
            HardwareVendor::Nvidia => "nvidia",
            HardwareVendor::Intel => "intel",
            HardwareVendor::Apple => "apple",
            HardwareVendor::Vaapi => "vaapi",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum HardwareCodec {
    H264,
    Hevc,
    Av1,
}

impl HardwareCodec {
    pub fn as_str(&self) -> &'static str {
        match self {
            HardwareCodec::H264 => "h264",
            HardwareCodec::Hevc => "hevc",
            HardwareCodec::Av1 => "av1",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HardwareEncoderInfo {
    pub encoder: String,
    pub vendor: HardwareVendor,
    pub codec: HardwareCodec,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe_latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HardwareCapabilityReport {
    pub probed_at: String,
    pub working_encoders: Vec<HardwareEncoderInfo>,
    pub tested_encoders: Vec<HardwareEncoderInfo>,
    pub preferred_h264_encoder: String,
    pub preferred_hevc_encoder: String,
}

impl Default for HardwareCapabilityReport {
    fn default() -> Self {
        Self {
            probed_at: chrono::Utc::now().to_rfc3339(),
            working_encoders: Vec::new(),
            tested_encoders: Vec::new(),
            preferred_h264_encoder: "libx264".to_string(),
            preferred_hevc_encoder: "libx265".to_string(),
        }
    }
}

impl HardwareCapabilityReport {
    /// A neutral report used when hardware acceleration is disabled or no
    /// probe has run yet.
    pub fn software_only() -> Self {
        Self::default()
    }
}

/* -------------------------------------------------------------------------- */
/* Environment & binaries                                                     */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BinaryName {
    Ffmpeg,
    Ffprobe,
}

impl BinaryName {
    pub fn base_name(&self) -> &'static str {
        match self {
            BinaryName::Ffmpeg => "ffmpeg",
            BinaryName::Ffprobe => "ffprobe",
        }
    }

    pub fn executable_name(&self) -> &'static str {
        if cfg!(windows) {
            match self {
                BinaryName::Ffmpeg => "ffmpeg.exe",
                BinaryName::Ffprobe => "ffprobe.exe",
            }
        } else {
            self.base_name()
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BinarySource {
    Explicit,
    Managed,
    Path,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BinaryInfo {
    pub name: BinaryName,
    pub path: String,
    pub version: String,
    pub source: BinarySource,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BinaryDiscoveryResult {
    pub ffmpeg: Option<BinaryInfo>,
    pub ffprobe: Option<BinaryInfo>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FfmpegDownloadStage {
    Downloading,
    Verifying,
    Extracting,
    Done,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegDownloadProgress {
    pub stage: FfmpegDownloadStage,
    /// 0–100 when a total size is known, otherwise `None`.
    pub percent: Option<f64>,
    pub received_bytes: u64,
    pub total_bytes: Option<u64>,
    pub message: String,
}

/* -------------------------------------------------------------------------- */
/* LLM providers                                                              */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    OpenaiCompatible,
    Ollama,
    Anthropic,
    Gemini,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub id: String,
    pub name: String,
    pub kind: ProviderKind,
    pub base_url: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

/* -------------------------------------------------------------------------- */
/* Jobs & execution plans                                                     */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RiskLevel {
    Safe,
    Reencode,
    Destructive,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JobSpec {
    pub id: String,
    pub title: String,
    pub input_indices: Vec<usize>,
    pub output_file_name: String,
    pub output_ext: String,
    pub argv: Vec<String>,
    pub risk_level: RiskLevel,
    pub explanation: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlanMode {
    PerFile,
    MergeAll,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlan {
    pub mode: PlanMode,
    pub summary: String,
    pub warnings: Vec<String>,
    pub used_hardware_accel: Option<String>,
    pub jobs: Vec<JobSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepairProposal {
    pub diagnosis: String,
    pub fixed_argv: Vec<String>,
    pub fallback_to_software: bool,
    pub explanation: String,
}

/* -------------------------------------------------------------------------- */
/* Presets                                                                    */
/* -------------------------------------------------------------------------- */

pub const PRESET_VERSION: &str = "morf-preset-v1";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PresetParameterType {
    String,
    Number,
    Select,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PresetParameter {
    pub key: String,
    pub label: String,
    #[serde(rename = "type")]
    pub param_type: PresetParameterType,
    pub default_value: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
}

/// Parameter values supplied by the renderer: strings or numbers.
pub type ParamValues = std::collections::BTreeMap<String, serde_json::Value>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PresetTemplate {
    pub version: String,
    pub id: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub mode: PlanMode,
    pub output_ext: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_suffix: Option<String>,
    pub argv_template: Vec<String>,
    pub parameters: Vec<PresetParameter>,
}

/* -------------------------------------------------------------------------- */
/* Queue                                                                      */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ConflictPolicy {
    Rename,
    Overwrite,
    Skip,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum QueueJobState {
    Queued,
    Running,
    Verifying,
    Succeeded,
    Repairing,
    Failed,
    Canceled,
}

impl QueueJobState {
    pub fn is_active(&self) -> bool {
        matches!(
            self,
            QueueJobState::Queued
                | QueueJobState::Running
                | QueueJobState::Verifying
                | QueueJobState::Repairing
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VerificationSummary {
    pub output_path: String,
    pub size_bytes: i64,
    pub duration_sec: Option<f64>,
    pub video_streams: u32,
    pub audio_streams: u32,
    pub subtitle_streams: u32,
    pub valid: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProgressSample {
    pub percent: Option<f64>,
    pub fps: Option<f64>,
    pub speed: Option<f64>,
    pub bitrate_kbps: Option<f64>,
    pub eta_sec: Option<f64>,
    pub out_time_sec: Option<f64>,
    pub indeterminate: bool,
    pub done: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum QueueEventType {
    State,
    Progress,
    Log,
    Verification,
    Repair,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueueEvent {
    #[serde(rename = "type")]
    pub event_type: QueueEventType,
    pub job_id: String,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<QueueJobState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_state: Option<QueueJobState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<ProgressSample>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification: Option<VerificationSummary>,
}

impl QueueEvent {
    fn base(event_type: QueueEventType, job_id: impl Into<String>) -> Self {
        Self {
            event_type,
            job_id: job_id.into(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            state: None,
            previous_state: None,
            progress: None,
            attempt: None,
            message: None,
            lines: None,
            verification: None,
        }
    }

    pub fn state(job_id: impl Into<String>, previous: Option<QueueJobState>, next: QueueJobState) -> Self {
        let mut event = Self::base(QueueEventType::State, job_id);
        event.previous_state = previous;
        event.state = Some(next);
        event
    }

    pub fn progress(job_id: impl Into<String>, sample: ProgressSample) -> Self {
        let mut event = Self::base(QueueEventType::Progress, job_id);
        event.progress = Some(sample);
        event
    }

    pub fn progress_message(job_id: impl Into<String>, message: impl Into<String>) -> Self {
        let mut event = Self::base(QueueEventType::Progress, job_id);
        event.message = Some(message.into());
        event
    }

    pub fn log(job_id: impl Into<String>, lines: Vec<String>) -> Self {
        let mut event = Self::base(QueueEventType::Log, job_id);
        event.lines = Some(lines);
        event
    }

    pub fn log_message(job_id: impl Into<String>, message: impl Into<String>) -> Self {
        let mut event = Self::base(QueueEventType::Log, job_id);
        event.message = Some(message.into());
        event
    }

    pub fn error(job_id: impl Into<String>, message: impl Into<String>) -> Self {
        let mut event = Self::base(QueueEventType::Error, job_id);
        event.message = Some(message.into());
        event
    }

    pub fn repair(job_id: impl Into<String>, attempt: u32, message: impl Into<String>) -> Self {
        let mut event = Self::base(QueueEventType::Repair, job_id);
        event.attempt = Some(attempt);
        event.message = Some(message.into());
        event
    }

    pub fn verification(job_id: impl Into<String>, summary: VerificationSummary) -> Self {
        let mut event = Self::base(QueueEventType::Verification, job_id);
        event.verification = Some(summary);
        event
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueueJobRecord {
    pub id: String,
    pub job: JobSpec,
    pub input_paths: Vec<String>,
    pub output_dir: String,
    pub input_summaries: Vec<MediaProbeSummary>,
    pub state: QueueJobState,
    pub output_path: Option<String>,
    pub attempts: u32,
    pub repair_attempts: u32,
    pub progress: Option<ProgressSample>,
    pub stderr_tail: Vec<String>,
    pub verification: Option<VerificationSummary>,
    pub error: Option<String>,
    pub skipped: bool,
    pub pid: Option<u32>,
}

impl QueueJobRecord {
    pub fn new(
        job: JobSpec,
        input_paths: Vec<String>,
        output_dir: String,
        input_summaries: Vec<MediaProbeSummary>,
    ) -> Self {
        let id = job.id.clone();
        Self {
            id,
            job,
            input_paths,
            output_dir,
            input_summaries,
            state: QueueJobState::Queued,
            output_path: None,
            attempts: 0,
            repair_attempts: 0,
            progress: None,
            stderr_tail: Vec::new(),
            verification: None,
            error: None,
            skipped: false,
            pid: None,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum OutputDirMode {
    SameDirSubfolder,
    Custom,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionMode {
    Confirm,
    Auto,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    Dark,
    Light,
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub providers: Vec<ProviderConfig>,
    pub active_provider_id: String,
    pub output_dir_mode: OutputDirMode,
    pub output_subfolder: String,
    pub custom_output_dir: String,
    pub conflict_policy: ConflictPolicy,
    pub concurrency: u32,
    pub execution_mode: ExecutionMode,
    pub auto_repair: bool,
    pub max_repair_attempts: u32,
    pub use_hardware_accel: bool,
    pub theme: ThemeMode,
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
}

/// Partial update accepted by `settings_update`. Unknown keys are tolerated so
/// forward-compatible frontends never break config saves.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppConfigPatch {
    pub providers: Option<Vec<ProviderConfig>>,
    pub active_provider_id: Option<String>,
    pub output_dir_mode: Option<OutputDirMode>,
    pub output_subfolder: Option<String>,
    pub custom_output_dir: Option<String>,
    pub conflict_policy: Option<ConflictPolicy>,
    pub concurrency: Option<u32>,
    pub execution_mode: Option<ExecutionMode>,
    pub auto_repair: Option<bool>,
    pub max_repair_attempts: Option<u32>,
    pub use_hardware_accel: Option<bool>,
    pub theme: Option<ThemeMode>,
    pub ffmpeg_path: Option<String>,
    pub ffprobe_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub config: AppConfig,
    pub api_keys: std::collections::BTreeMap<String, Option<String>>,
    pub safe_storage_available: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipc_result_serializes_exact_tagged_envelope() {
        let ok: IpcResult<i32> = ipc_ok(7);
        assert_eq!(serde_json::to_string(&ok).unwrap(), r#"{"ok":true,"data":7}"#);
        let err: IpcResult<i32> = ipc_err("CODE", "boom");
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"ok":false,"error":{"code":"CODE","message":"boom"}}"#
        );
    }

    #[test]
    fn job_spec_serializes_camel_case_keys() {
        let job = JobSpec {
            id: "j1".into(),
            title: "t".into(),
            input_indices: vec![0],
            output_file_name: "out.mp4".into(),
            output_ext: "mp4".into(),
            argv: vec!["-i".into(), "{{INPUT_0}}".into(), "{{OUTPUT}}".into()],
            risk_level: RiskLevel::Safe,
            explanation: "copy".into(),
        };
        let v = serde_json::to_value(&job).unwrap();
        assert_eq!(v["inputIndices"], serde_json::json!([0]));
        assert_eq!(v["outputFileName"], "out.mp4");
        assert_eq!(v["riskLevel"], "safe");
        assert!(v.get("input_indices").is_none());
    }

    #[test]
    fn queue_event_omits_absent_optional_fields() {
        let ev = QueueEvent::state("j1", None, QueueJobState::Queued);
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["type"], "state");
        assert_eq!(v["jobId"], "j1");
        assert_eq!(v["state"], "queued");
        assert!(v.get("progress").is_none());
        assert!(v.get("previousState").is_none());
    }

    #[test]
    fn enum_serde_matches_typescript_unions() {
        assert_eq!(serde_json::to_string(&PlanMode::PerFile).unwrap(), "\"per_file\"");
        assert_eq!(serde_json::to_string(&ProviderKind::OpenaiCompatible).unwrap(), "\"openai-compatible\"");
        assert_eq!(serde_json::to_string(&HardwareVendor::Nvidia).unwrap(), "\"nvidia\"");
        assert_eq!(serde_json::to_string(&HardwareCodec::Hevc).unwrap(), "\"hevc\"");
        assert_eq!(serde_json::to_string(&OutputDirMode::SameDirSubfolder).unwrap(), "\"same-dir-subfolder\"");
    }
}
