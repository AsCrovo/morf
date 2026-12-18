/**
 * Pure IPC channel names and DTO type definitions shared by main, preload,
 * renderer, and tests. This module must stay runtime-dependency free so it can
 * be bundled into the sandboxed preload script and the browser renderer
 * without pulling in Node built-ins or Zod.
 */
import type {
  BinaryDiscoveryResult,
  ConflictPolicy,
  ExecutionPlan,
  FfmpegDownloadProgress,
  HardwareCapabilityReport,
  MediaProbeSummary,
  PresetTemplate,
  ProviderConfig,
  QueueEvent,
  QueueJobRecord,
  RepairProposal,
} from '@morf/core';

export type { FfmpegDownloadProgress, QueueEvent, QueueJobRecord } from '@morf/core';

/* -------------------------------------------------------------------------- */
/* Canonical channel names                                                    */
/* -------------------------------------------------------------------------- */

export const IPC_CHANNELS = {
  envDetect: 'env:detect',
  envDownloadFfmpeg: 'env:downloadFfmpeg',
  envCancelDownload: 'env:cancelDownload',
  envDownloadProgress: 'env:downloadProgress',

  mediaExpandPaths: 'media:expandPaths',
  mediaProbe: 'media:probe',

  planGenerate: 'plan:generate',
  planRepair: 'plan:repair',

  queueEnqueue: 'queue:enqueue',
  queueCancel: 'queue:cancel',
  queueRetry: 'queue:retry',
  queuePause: 'queue:pause',
  queueResume: 'queue:resume',
  queueClearFinished: 'queue:clearFinished',
  queueSnapshot: 'queue:snapshot',
  queueEvent: 'queue:event',
  queueSnapshotEvent: 'queue:snapshotEvent',

  presetList: 'preset:list',
  presetBuiltinIds: 'preset:builtinIds',
  presetSave: 'preset:save',
  presetDelete: 'preset:delete',
  presetExport: 'preset:export',
  presetImport: 'preset:import',
  presetExportFile: 'preset:exportFile',
  presetImportFile: 'preset:importFile',
  presetRender: 'preset:render',

  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  settingsSetApiKey: 'settings:setApiKey',
  settingsDeleteApiKey: 'settings:deleteApiKey',
  settingsTestProvider: 'settings:testProvider',
  settingsListOllamaModels: 'settings:listOllamaModels',

  shellPickFiles: 'shell:pickFiles',
  shellPickFolder: 'shell:pickFolder',
  shellOpenPath: 'shell:openPath',
  shellShowInFolder: 'shell:showInFolder',

  windowMinimize: 'window:minimize',
  windowMaximizeToggle: 'window:maximizeToggle',
  windowClose: 'window:close',
  windowIsMaximized: 'window:isMaximized',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

/* -------------------------------------------------------------------------- */
/* Structured result envelope                                                 */
/* -------------------------------------------------------------------------- */

export interface IpcError {
  code: string;
  message: string;
}

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: IpcError };

/* -------------------------------------------------------------------------- */
/* Config & settings view DTOs (renderer-safe)                                */
/* -------------------------------------------------------------------------- */

export type OutputDirMode = 'same-dir-subfolder' | 'custom';
export type ExecutionMode = 'confirm' | 'auto';
export type ThemeMode = 'dark' | 'light' | 'system';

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
}

/** Partial config update accepted by `settings:update`. */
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

/** Main -> renderer push payload for `env:downloadProgress`. */
export type EnvDownloadProgressPush = FfmpegDownloadProgress;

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
/* Public API surface exposed on `window.morf`                                */
/* -------------------------------------------------------------------------- */

export interface MorfApi {
  env: {
    detect(input?: EnvDetectInput): Promise<IpcResult<EnvDetectResult>>;
    downloadFfmpeg(input?: EnvDownloadFfmpegInput): Promise<IpcResult<EnvDownloadFfmpegResult>>;
    cancelDownload(): Promise<IpcResult<EnvCancelDownloadResult>>;
    /** Subscribe to FFmpeg download progress push events. Returns an unsubscribe function. */
    onDownloadProgress(listener: (event: EnvDownloadProgressPush) => void): () => void;
  };
  media: {
    expandPaths(input: MediaExpandPathsInput): Promise<IpcResult<MediaExpandPathsResult>>;
    probe(input: MediaProbeInput): Promise<IpcResult<MediaProbeResult>>;
  };
  plan: {
    generate(input: PlanGenerateInput): Promise<IpcResult<ExecutionPlan>>;
    repair(input: PlanRepairInput): Promise<IpcResult<PlanRepairResult>>;
  };
  queue: {
    enqueue(input: QueueEnqueueInput): Promise<IpcResult<QueueEnqueueResult>>;
    cancel(input?: QueueCancelInput): Promise<IpcResult<QueueCancelResult>>;
    retry(input: QueueRetryInput): Promise<IpcResult<QueueRetryResult>>;
    pause(): Promise<IpcResult<QueueSnapshot>>;
    resume(): Promise<IpcResult<QueueSnapshot>>;
    clearFinished(): Promise<IpcResult<QueueSnapshot>>;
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
  /** Resolve native filesystem paths for dropped `File` objects (sandbox-safe). */
  getPathsForDroppedFiles(files: File[]): string[];
}

/** Event payload for the main -> renderer `queue:event` push channel. */
export type QueueEventPush = QueueEvent;

/** Event payload for the main -> renderer snapshot push channel. */
export type QueueSnapshotPush = QueueSnapshot;

/** Event payload for the main -> renderer FFmpeg download progress push channel. */
export type EnvDownloadProgressEventPush = EnvDownloadProgressPush;
