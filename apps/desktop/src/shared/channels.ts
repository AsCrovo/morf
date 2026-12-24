/**
 * Pure DTO type definitions and the renderer-facing bridge contract (`MorfApi`).
 *
 * Every interface below mirrors a Rust struct in `crates/morf-core` that is
 * serialized with `#[serde(rename_all = "camelCase")]`. Keep field names in
 * sync with the Rust schema so Tauri `invoke` payloads round-trip losslessly.
 *
 * This module stays runtime-dependency free: it is imported by the renderer
 * bundle and by unit tests without pulling in any Node or DOM bindings.
 */

/* -------------------------------------------------------------------------- */
/* Structured result envelope                                                 */
/* -------------------------------------------------------------------------- */

export interface IpcError {
  code: string;
  message: string;
}

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: IpcError };

export const IPC_OK = true;

/* -------------------------------------------------------------------------- */
/* Media probe                                                                */
/* -------------------------------------------------------------------------- */

export interface VideoStreamInfo {
  index: number;
  codec: string;
  width: number;
  height: number;
  fps: number | null;
  pixFmt: string | null;
  bitDepth: number | null;
  isHdr: boolean;
}

export interface AudioStreamInfo {
  index: number;
  codec: string;
  channels: number | null;
  sampleRate: number | null;
  language?: string;
}

export interface SubtitleStreamInfo {
  index: number;
  codec: string;
  isImageBased: boolean;
  language?: string;
}

export interface MediaProbeSummary {
  path: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
  formatName: string;
  durationSec: number | null;
  bitRate: number | null;
  videoStreams: VideoStreamInfo[];
  audioStreams: AudioStreamInfo[];
  subtitleStreams: SubtitleStreamInfo[];
}

/* -------------------------------------------------------------------------- */
/* Hardware capabilities                                                      */
/* -------------------------------------------------------------------------- */

export type HardwareVendor = 'amd' | 'nvidia' | 'intel' | 'apple' | 'vaapi';
export type HardwareCodec = 'h264' | 'hevc' | 'av1';

export interface HardwareEncoderInfo {
  encoder: string;
  vendor: HardwareVendor;
  codec: HardwareCodec;
  available: boolean;
  probeLatencyMs?: number;
  error?: string;
}

export interface HardwareCapabilityReport {
  probedAt: string;
  workingEncoders: HardwareEncoderInfo[];
  testedEncoders: HardwareEncoderInfo[];
  preferredH264Encoder: string;
  preferredHevcEncoder: string;
}

/* -------------------------------------------------------------------------- */
/* Environment & binaries                                                     */
/* -------------------------------------------------------------------------- */

export type BinaryName = 'ffmpeg' | 'ffprobe';
export type BinarySource = 'explicit' | 'managed' | 'path';

export interface BinaryInfo {
  name: BinaryName;
  path: string;
  version: string;
  source: BinarySource;
}

export interface BinaryDiscoveryResult {
  ffmpeg: BinaryInfo | null;
  ffprobe: BinaryInfo | null;
}

export type FfmpegDownloadStage = 'downloading' | 'verifying' | 'extracting' | 'done' | 'error';

export interface FfmpegDownloadProgress {
  stage: FfmpegDownloadStage;
  /** 0–100 when a total size is known, otherwise `null`. */
  percent: number | null;
  receivedBytes: number;
  totalBytes: number | null;
  message: string;
}

/* -------------------------------------------------------------------------- */
/* LLM providers                                                              */
/* -------------------------------------------------------------------------- */

export type ProviderKind = 'openai-compatible' | 'ollama' | 'anthropic' | 'gemini';

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  temperature?: number;
  timeoutMs?: number;
}

/* -------------------------------------------------------------------------- */
/* Jobs & execution plans                                                     */
/* -------------------------------------------------------------------------- */

export type RiskLevel = 'safe' | 'reencode' | 'destructive';

export interface JobSpec {
  id: string;
  title: string;
  /** Zero-based indices into the originally loaded files only (0..N-1). */
  inputIndices: number[];
  outputFileName: string;
  outputExt: string;
  argv: string[];
  riskLevel: RiskLevel;
  explanation: string;
  /** Upstream job ids in the same plan that must succeed before this job runs. */
  dependsOn?: string[];
  /** Temporary segment output removed automatically once all consumers succeed. */
  intermediate?: boolean;
}

export type PlanMode = 'per_file' | 'merge_all';

export interface ExecutionPlan {
  mode: PlanMode;
  summary: string;
  warnings: string[];
  usedHardwareAccel: string | null;
  jobs: JobSpec[];
}

export interface RepairProposal {
  diagnosis: string;
  fixedArgv: string[];
  fallbackToSoftware: boolean;
  explanation: string;
}

/* -------------------------------------------------------------------------- */
/* Presets                                                                    */
/* -------------------------------------------------------------------------- */

export type PresetParameterType = 'string' | 'number' | 'select';

/**
 * How a preset is consumed: deterministic FFmpeg argv template (`command`),
 * natural-language prompt (`prompt`), or deterministic multi-range keep/remove
 * + concat plan driven by the `mode` + `ranges` parameters (`multi-range`).
 */
export type PresetKind = 'command' | 'prompt' | 'multi-range';

export interface PresetParameter {
  key: string;
  label: string;
  type: PresetParameterType;
  defaultValue: string | number;
  options?: string[];
  min?: number;
  max?: number;
}

export interface PresetTemplate {
  version: 'morf-preset-v1';
  id: string;
  name: string;
  description: string;
  category: string;
  mode: PlanMode;
  outputExt: string;
  outputSuffix?: string;
  argvTemplate: string[];
  parameters: PresetParameter[];
  /** Omitted legacy JSON means `command`. */
  kind?: PresetKind;
  /** Natural-language template interpolating {{param}} slots (only for `prompt` presets). */
  promptTemplate?: string;
}

/* -------------------------------------------------------------------------- */
/* Queue                                                                      */
/* -------------------------------------------------------------------------- */

export type ConflictPolicy = 'rename' | 'overwrite' | 'skip';

export type QueueJobState =
  | 'queued'
  | 'running'
  | 'verifying'
  | 'succeeded'
  | 'repairing'
  | 'failed'
  | 'canceled';

export interface VerificationSummary {
  outputPath: string;
  sizeBytes: number;
  durationSec: number | null;
  videoStreams: number;
  audioStreams: number;
  subtitleStreams: number;
  valid: boolean;
}

export interface ProgressSample {
  percent: number | null;
  fps: number | null;
  speed: number | null;
  bitrateKbps: number | null;
  etaSec: number | null;
  outTimeSec: number | null;
  indeterminate: boolean;
  done: boolean;
}

export type QueueEventType = 'state' | 'progress' | 'log' | 'verification' | 'repair' | 'error';

export interface QueueEvent {
  type: QueueEventType;
  jobId: string;
  timestamp: string;
  state?: QueueJobState;
  previousState?: QueueJobState;
  progress?: ProgressSample;
  attempt?: number;
  message?: string;
  lines?: string[];
  verification?: VerificationSummary;
}

export interface QueueJobRecord {
  id: string;
  job: JobSpec;
  inputPaths: string[];
  outputDir: string;
  inputSummaries: MediaProbeSummary[];
  state: QueueJobState;
  outputPath: string | null;
  attempts: number;
  repairAttempts: number;
  progress: ProgressSample | null;
  stderrTail: string[];
  verification: VerificationSummary | null;
  error: string | null;
  skipped: boolean;
  pid: number | null;
}

/* -------------------------------------------------------------------------- */
/* Config & settings DTOs (renderer-safe)                                     */
/* -------------------------------------------------------------------------- */

export type OutputDirMode = 'same-dir-subfolder' | 'custom';
export type ExecutionMode = 'confirm' | 'auto';
export type ThemeMode = 'dark' | 'light' | 'system';
export type OutputNamingMode = 'preset-default' | 'keep-original' | 'custom-suffix';

export interface AppConfig {
  providers: ProviderConfig[];
  activeProviderId: string;
  outputDirMode: OutputDirMode;
  /** Subfolder created next to the first input when outputDirMode is `same-dir-subfolder`. */
  outputSubfolder: string;
  customOutputDir: string;
  conflictPolicy: ConflictPolicy;
  concurrency: number;
  executionMode: ExecutionMode;
  autoRepair: boolean;
  maxRepairAttempts: number;
  useHardwareAccel: boolean;
  theme: ThemeMode;
  ffmpegPath: string;
  ffprobePath: string;
  /** How final (non-intermediate) output files are named. */
  outputNamingMode: OutputNamingMode;
  /** Unified suffix used by `custom-suffix`. */
  outputCustomSuffix: string;
  /** Automatically clear succeeded jobs after completion. */
  autoClearCompleted: boolean;
  /** Automatically clear the media pool once every queued job succeeds. */
  autoClearMediaPoolOnComplete: boolean;
  /** Replace the original file with the verified single-source output. */
  replaceOriginal: boolean;
}

/** Safe defaults mirrored from the Rust `AppConfig` defaults. */
export const DEFAULT_OUTPUT_NAMING_MODE: OutputNamingMode = 'preset-default';
export const DEFAULT_OUTPUT_CUSTOM_SUFFIX = '_morf';
export const DEFAULT_AUTO_CLEAR_COMPLETED = false;
export const DEFAULT_AUTO_CLEAR_MEDIA_POOL_ON_COMPLETE = false;
export const DEFAULT_REPLACE_ORIGINAL = false;

/**
 * Fill missing config fields with safe defaults so a legacy persisted config
 * (or a partial mock in tests) never produces `undefined` in the renderer.
 */
export function withConfigDefaults(config: Partial<AppConfig>): AppConfig {
  return {
    providers: [],
    activeProviderId: '',
    outputDirMode: 'same-dir-subfolder',
    outputSubfolder: 'morf-output',
    customOutputDir: '',
    conflictPolicy: 'rename',
    concurrency: 1,
    executionMode: 'confirm',
    autoRepair: true,
    maxRepairAttempts: 2,
    useHardwareAccel: true,
    theme: 'dark',
    ffmpegPath: '',
    ffprobePath: '',
    ...config,
    outputNamingMode: config.outputNamingMode ?? DEFAULT_OUTPUT_NAMING_MODE,
    outputCustomSuffix: config.outputCustomSuffix ?? DEFAULT_OUTPUT_CUSTOM_SUFFIX,
    autoClearCompleted: config.autoClearCompleted ?? DEFAULT_AUTO_CLEAR_COMPLETED,
    autoClearMediaPoolOnComplete:
      config.autoClearMediaPoolOnComplete ?? DEFAULT_AUTO_CLEAR_MEDIA_POOL_ON_COMPLETE,
    replaceOriginal: config.replaceOriginal ?? DEFAULT_REPLACE_ORIGINAL,
  };
}

/** Partial config update accepted by `settings_update`. */
export type AppConfigPatch = Partial<AppConfig>;

export interface SettingsView {
  config: AppConfig;
  /** Masked preview per provider id, e.g. `sk-****1234`. NEVER plaintext. */
  apiKeys: Record<string, string | null>;
  safeStorageAvailable: boolean;
}

/* -------------------------------------------------------------------------- */
/* Environment & media DTOs                                                   */
/* -------------------------------------------------------------------------- */

export interface EnvDetectInput {
  forceRefresh?: boolean;
}

export interface EnvDetectResult {
  binaries: BinaryDiscoveryResult;
  hardware: HardwareCapabilityReport | null;
}

export interface EnvDownloadFfmpegInput {
  url?: string;
  expectedSha256?: string;
}

export type EnvDownloadFfmpegResult = EnvDetectResult;

export interface EnvCancelDownloadResult {
  canceled: boolean;
}

export interface MediaExpandPathsInput {
  paths: string[];
}

export interface MediaExpandPathsResult {
  filePaths: string[];
}

export interface MediaProbeInput {
  paths: string[];
}

export interface MediaProbeError {
  path: string;
  error: string;
}

export interface MediaProbeResult {
  files: MediaProbeSummary[];
  errors: MediaProbeError[];
}

/* -------------------------------------------------------------------------- */
/* Planner & repair DTOs                                                      */
/* -------------------------------------------------------------------------- */

export interface PlanGenerateInput {
  files: MediaProbeSummary[];
  userPrompt: string;
  providerId?: string;
  useHardwareAccel?: boolean;
}

export interface PlanRepairInput {
  jobId: string;
}

export interface PlanRepairResult {
  jobId: string;
  proposal: RepairProposal;
}

export interface PlanCancelResult {
  canceled: boolean;
}

/* -------------------------------------------------------------------------- */
/* Queue DTOs                                                                 */
/* -------------------------------------------------------------------------- */

export interface QueueEnqueueInput {
  plan: ExecutionPlan;
  inputPaths: string[];
  outputDir?: string;
  conflictPolicy?: ConflictPolicy;
  autoRepair?: boolean;
  providerId?: string;
}

export interface QueueEnqueueResult {
  jobIds: string[];
}

export interface QueueCancelInput {
  jobId?: string;
}

export interface QueueCancelResult {
  canceled: boolean;
}

export interface QueueRetryInput {
  jobId: string;
}

export interface QueueRetryResult {
  retried: boolean;
}

export interface QueueSnapshot {
  jobs: QueueJobRecord[];
  paused: boolean;
  activeCount: number;
}

/* -------------------------------------------------------------------------- */
/* Preset DTOs                                                                */
/* -------------------------------------------------------------------------- */

export interface PresetSaveInput {
  preset: PresetTemplate;
}

export interface PresetBuiltinIdsResult {
  ids: string[];
}

export interface PresetDeleteInput {
  id: string;
}

export interface PresetExportInput {
  ids?: string[];
}

export interface PresetExportResult {
  json: string;
}

export interface PresetImportInput {
  json: string;
}

export interface PresetImportResult {
  importedCount: number;
  presets: PresetTemplate[];
}

export interface PresetExportFileResult {
  savedPath: string | null;
}

export interface PresetImportFileResult {
  importedCount: number;
  presets: PresetTemplate[];
  canceled?: boolean;
}

export interface PresetRenderInput {
  presetId: string;
  inputPaths: string[];
  outputDir?: string;
  paramValues?: Record<string, string | number>;
  conflictPolicy?: ConflictPolicy;
  /**
   * Optional probed durations (seconds) per input path, used by duration-
   * dependent presets (multi-range `remove` mode). `null` entries mean the
   * duration is unknown and the trailing segment stays open-ended to EOF.
   */
  durationsSec?: (number | null)[];
}

/* -------------------------------------------------------------------------- */
/* Settings & secrets DTOs                                                    */
/* -------------------------------------------------------------------------- */

export interface SettingsSetApiKeyInput {
  providerId: string;
  apiKey: string;
}

export interface SettingsDeleteApiKeyInput {
  providerId: string;
}

export interface SettingsTestProviderInput {
  providerId: string;
}

export interface SettingsListOllamaModelsInput {
  baseUrl?: string;
}

export interface SettingsSetApiKeyResult {
  masked: string;
}

export interface SettingsDeleteApiKeyResult {
  removed: boolean;
}

export interface SettingsTestProviderResult {
  reachable: boolean;
  latencyMs: number;
  message: string;
}

export interface SettingsListOllamaModelsResult {
  models: string[];
}

/* -------------------------------------------------------------------------- */
/* Shell & window DTOs                                                        */
/* -------------------------------------------------------------------------- */

export interface ShellPickFilesResult {
  paths: string[];
}

export interface ShellPickFolderResult {
  path: string | null;
}

export interface ShellOpenPathInput {
  path: string;
}

export interface ShellOpenPathResult {
  error: string;
}

export interface ShellShowInFolderInput {
  path: string;
}

export interface ShellShowInFolderResult {
  ok: boolean;
}

export interface WindowIsMaximizedResult {
  maximized: boolean;
}

/* -------------------------------------------------------------------------- */
/* Native drag & drop                                                         */
/* -------------------------------------------------------------------------- */

export type NativeDragDropEvent =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' };

/* -------------------------------------------------------------------------- */
/* Public API surface exposed on `window.morf`                                */
/* -------------------------------------------------------------------------- */

export interface MorfApi {
  env: {
    detect(input?: EnvDetectInput): Promise<IpcResult<EnvDetectResult>>;
    downloadFfmpeg(input?: EnvDownloadFfmpegInput): Promise<IpcResult<EnvDownloadFfmpegResult>>;
    cancelDownload(): Promise<IpcResult<EnvCancelDownloadResult>>;
    /** Subscribe to FFmpeg download progress push events. Returns an unsubscribe function. */
    onDownloadProgress(listener: (event: FfmpegDownloadProgress) => void): () => void;
  };
  media: {
    expandPaths(input: MediaExpandPathsInput): Promise<IpcResult<MediaExpandPathsResult>>;
    probe(input: MediaProbeInput): Promise<IpcResult<MediaProbeResult>>;
  };
  plan: {
    generate(input: PlanGenerateInput): Promise<IpcResult<ExecutionPlan>>;
    repair(input: PlanRepairInput): Promise<IpcResult<PlanRepairResult>>;
    /** Abort the in-flight plan generation / repair request. */
    cancel(): Promise<IpcResult<PlanCancelResult>>;
  };
  queue: {
    enqueue(input: QueueEnqueueInput): Promise<IpcResult<QueueEnqueueResult>>;
    cancel(input?: QueueCancelInput): Promise<IpcResult<QueueCancelResult>>;
    retry(input: QueueRetryInput): Promise<IpcResult<QueueRetryResult>>;
    pause(): Promise<IpcResult<QueueSnapshot>>;
    resume(): Promise<IpcResult<QueueSnapshot>>;
    clearFinished(): Promise<IpcResult<QueueSnapshot>>;
    /** Clear only `succeeded` jobs (used by `autoClearCompleted`). */
    clearSucceeded(): Promise<IpcResult<QueueSnapshot>>;
    snapshot(): Promise<IpcResult<QueueSnapshot>>;
    /** Subscribe to live queue events. Returns an unsubscribe function. */
    onEvent(listener: (event: QueueEvent) => void): () => void;
    /** Subscribe to pushed queue snapshots. Returns an unsubscribe function. */
    onSnapshot(listener: (snapshot: QueueSnapshot) => void): () => void;
  };
  presets: {
    list(): Promise<IpcResult<PresetTemplate[]>>;
    builtinIds(): Promise<IpcResult<PresetBuiltinIdsResult>>;
    save(input: PresetSaveInput): Promise<IpcResult<PresetTemplate[]>>;
    remove(input: PresetDeleteInput): Promise<IpcResult<PresetTemplate[]>>;
    export(input?: PresetExportInput): Promise<IpcResult<PresetExportResult>>;
    import(input: PresetImportInput): Promise<IpcResult<PresetImportResult>>;
    exportFile(input?: PresetExportInput): Promise<IpcResult<PresetExportFileResult>>;
    importFile(): Promise<IpcResult<PresetImportFileResult>>;
    render(input: PresetRenderInput): Promise<IpcResult<ExecutionPlan>>;
  };
  settings: {
    get(): Promise<IpcResult<SettingsView>>;
    update(patch: AppConfigPatch): Promise<IpcResult<SettingsView>>;
    setApiKey(input: SettingsSetApiKeyInput): Promise<IpcResult<SettingsSetApiKeyResult>>;
    deleteApiKey(input: SettingsDeleteApiKeyInput): Promise<IpcResult<SettingsDeleteApiKeyResult>>;
    testProvider(input: SettingsTestProviderInput): Promise<IpcResult<SettingsTestProviderResult>>;
    listOllamaModels(
      input?: SettingsListOllamaModelsInput,
    ): Promise<IpcResult<SettingsListOllamaModelsResult>>;
  };
  shell: {
    pickFiles(): Promise<IpcResult<ShellPickFilesResult>>;
    pickFolder(): Promise<IpcResult<ShellPickFolderResult>>;
    openPath(input: ShellOpenPathInput): Promise<IpcResult<ShellOpenPathResult>>;
    showInFolder(input: ShellShowInFolderInput): Promise<IpcResult<ShellShowInFolderResult>>;
  };
  window: {
    minimize(): Promise<IpcResult<null>>;
    maximizeToggle(): Promise<IpcResult<WindowIsMaximizedResult>>;
    close(): Promise<IpcResult<null>>;
    isMaximized(): Promise<IpcResult<WindowIsMaximizedResult>>;
  };
  /** Resolve native filesystem paths for dropped `File` objects (browser fallback only). */
  getPathsForDroppedFiles(files: File[]): string[];
  /** Subscribe to Tauri 2 native OS drag-and-drop events. Returns an unsubscribe function. */
  onDragDrop(listener: (event: NativeDragDropEvent) => void): () => void;
}

/* -------------------------------------------------------------------------- */
/* Tauri event names (Rust `AppHandle::emit` -> JS `listen`)                  */
/* -------------------------------------------------------------------------- */

export const MORF_EVENTS = {
  queueEvent: 'morf://queue-event',
  queueSnapshot: 'morf://queue-snapshot',
  downloadProgress: 'morf://download-progress',
} as const;

/* -------------------------------------------------------------------------- */
/* Tauri command names (JS `invoke` -> Rust `#[tauri::command]`)              */
/* -------------------------------------------------------------------------- */

export const MORF_COMMANDS = {
  envDetect: 'env_detect',
  envDownloadFfmpeg: 'env_download_ffmpeg',
  envCancelDownload: 'env_cancel_download',

  mediaExpandPaths: 'media_expand_paths',
  mediaProbe: 'media_probe',

  planGenerate: 'plan_generate',
  planRepair: 'plan_repair',
  planCancel: 'plan_cancel',

  queueEnqueue: 'queue_enqueue',
  queueCancel: 'queue_cancel',
  queueRetry: 'queue_retry',
  queuePause: 'queue_pause',
  queueResume: 'queue_resume',
  queueClearFinished: 'queue_clear_finished',
  queueClearSucceeded: 'queue_clear_succeeded',
  queueSnapshot: 'queue_snapshot',

  presetList: 'preset_list',
  presetBuiltinIds: 'preset_builtin_ids',
  presetSave: 'preset_save',
  presetDelete: 'preset_delete',
  presetExport: 'preset_export',
  presetImport: 'preset_import',
  presetExportFile: 'preset_export_file',
  presetImportFile: 'preset_import_file',
  presetRender: 'preset_render',

  settingsGet: 'settings_get',
  settingsUpdate: 'settings_update',
  settingsSetApiKey: 'settings_set_api_key',
  settingsDeleteApiKey: 'settings_delete_api_key',
  settingsTestProvider: 'settings_test_provider',
  settingsListOllamaModels: 'settings_list_ollama_models',

  shellPickFiles: 'shell_pick_files',
  shellPickFolder: 'shell_pick_folder',
  shellOpenPath: 'shell_open_path',
  shellShowInFolder: 'shell_show_in_folder',
} as const;
