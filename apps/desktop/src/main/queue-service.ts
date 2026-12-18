import path from 'node:path';

import {
  JobQueue,
  createProvider,
  discoverBinaries,
  detectHardwareCapabilities,
  downloadFfmpegBinaries,
  generatePlan,
  probeMedia,
  proposeRepair,
  renderPreset,
  validateAndResolveJob,
  validateJobSpec,
  verifyOutputMedia,
} from '@morf/core';
import type {
  BinaryDiscoveryResult,
  ConflictPolicy,
  DownloadFfmpegOptions,
  ExecutionPlan,
  FfmpegDownloadProgress,
  GuardedJob,
  HardwareCapabilityReport,
  JobQueueOptions,
  LLMClient,
  MediaProbeSummary,
  PresetTemplate,
  ProviderConfig,
  QueueEvent,
  QueueJobRecord,
  RepairProposal,
} from '@morf/core';

import type {
  EnvDetectResult,
  EnvDownloadFfmpegResult,
  MediaProbeResult,
  PlanRepairResult,
  QueueEnqueueResult,
  QueueSnapshot,
  SettingsListOllamaModelsResult,
  SettingsTestProviderResult,
} from '../shared/ipc';
import { ipcErr, ipcOk } from '../shared/ipc';
import type { IpcResult } from '../shared/channels';
import type { ConfigStore } from './config-store';
import type { PresetStore } from './preset-store';
import type { SecretStore } from './secret-store';
import { expandMediaPaths } from './media-scanner';

/** Managed bin directory defaults next to the config store's user data dir. */
function defaultManagedBinDir(configStore: ConfigStore): string {
  const configPath = (configStore as { filePath?: string }).filePath;
  if (typeof configPath === 'string' && configPath.length > 0) {
    return path.join(path.dirname(configPath), 'bin');
  }
  return path.join(process.cwd(), 'morf-ffmpeg-bin');
}

export interface QueueServiceDeps {
  configStore: ConfigStore;
  secretStore: SecretStore;
  presetStore: PresetStore;
  /** Optional fetch override for deterministic tests. */
  fetchImpl?: typeof fetch;
  /** Managed directory for downloaded FFmpeg binaries (`<userData>/bin`). */
  managedBinDir?: string;
  /** Test seam injecting a fake downloader implementation. */
  downloadFfmpegImpl?: typeof downloadFfmpegBinaries;
  /** Test seam replacing post-extract `-version` binary verification. */
  verifyDownloadedBinaries?: (targetDir: string) => Promise<BinaryDiscoveryResult>;
  /** Test seam replacing environment binary discovery. */
  discoverBinariesImpl?: typeof discoverBinaries;
}

export interface RuntimeEnvironment {
  binaries: BinaryDiscoveryResult;
  hardware: HardwareCapabilityReport | null;
  detectedAt: number;
}

export type QueueBroadcaster = (event: QueueEvent) => void;
export type SnapshotBroadcaster = (snapshot: QueueSnapshot) => void;
export type DownloadProgressBroadcaster = (event: FfmpegDownloadProgress) => void;

const ACTIVE_STATES = new Set(['queued', 'running', 'verifying', 'repairing']);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fallbackHardware(hardware: HardwareCapabilityReport | null): HardwareCapabilityReport {
  return {
    probedAt: hardware?.probedAt ?? new Date().toISOString(),
    workingEncoders: [],
    testedEncoders: hardware?.testedEncoders ?? [],
    preferredH264Encoder: 'libx264',
    preferredHevcEncoder: 'libx265',
  };
}

/**
 * Main-process orchestration layer around @morf/core. All provider clients and
 * secret decryption happen here; nothing secret ever crosses to the renderer.
 */
export class QueueService {
  private readonly configStore: ConfigStore;
  private readonly secretStore: SecretStore;
  private readonly presetStore: PresetStore;
  private readonly fetchImpl: typeof fetch;
  readonly managedBinDir: string;
  private readonly downloadFfmpegImpl: typeof downloadFfmpegBinaries;
  private readonly verifyDownloadedBinaries: ((targetDir: string) => Promise<BinaryDiscoveryResult>) | undefined;
  private readonly discoverBinariesImpl: typeof discoverBinaries;

  private envCache: RuntimeEnvironment | null = null;
  private envPromise: Promise<RuntimeEnvironment> | null = null;
  private activeDownload: AbortController | null = null;
  private downloadInFlight = false;
  private readonly downloadProgressListeners = new Set<DownloadProgressBroadcaster>();

  private queue: JobQueue | null = null;
  private queueUnsubscribe: (() => void) | null = null;
  private queueKey = '';
  /**
   * Finished records preserved across a queue rebind (settings changed while
   * idle) so history is never silently discarded. Cleared by `clearFinished`.
   */
  private archivedJobs: QueueJobRecord[] = [];
  /** Pause intent persists across queue rebinds until explicitly resumed. */
  private pausedIntent = false;
  private readonly eventListeners = new Set<QueueBroadcaster>();
  private readonly snapshotListeners = new Set<SnapshotBroadcaster>();
  private readonly jobProviders = new Map<string, string>();
  private disposed = false;

  constructor(deps: QueueServiceDeps) {
    this.configStore = deps.configStore;
    this.secretStore = deps.secretStore;
    this.presetStore = deps.presetStore;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.managedBinDir = deps.managedBinDir ?? defaultManagedBinDir(deps.configStore);
    this.downloadFfmpegImpl = deps.downloadFfmpegImpl ?? downloadFfmpegBinaries;
    this.verifyDownloadedBinaries = deps.verifyDownloadedBinaries;
    this.discoverBinariesImpl = deps.discoverBinariesImpl ?? discoverBinaries;
  }

  /* ---------------------------------------------------------------------- */
  /* Environment discovery                                                  */
  /* ---------------------------------------------------------------------- */

  async detectEnvironment(forceRefresh = false): Promise<EnvDetectResult> {
    if (!forceRefresh && this.envCache) {
      return { binaries: this.envCache.binaries, hardware: this.envCache.hardware };
    }
    if (!forceRefresh && this.envPromise) {
      const pending = await this.envPromise;
      return { binaries: pending.binaries, hardware: pending.hardware };
    }
    const work = this.runDetection();
    this.envPromise = work;
    try {
      const env = await work;
      return { binaries: env.binaries, hardware: env.hardware };
    } finally {
      if (this.envPromise === work) this.envPromise = null;
    }
  }

  private async runDetection(): Promise<RuntimeEnvironment> {
    const config = this.configStore.get();
    const binaries = await this.discoverBinariesImpl({
      ...(config.ffmpegPath.trim().length > 0 ? { ffmpegPath: config.ffmpegPath.trim() } : {}),
      ...(config.ffprobePath.trim().length > 0 ? { ffprobePath: config.ffprobePath.trim() } : {}),
      managedBinDir: this.managedBinDir,
    });
    let hardware: HardwareCapabilityReport | null = null;
    if (binaries.ffmpeg) {
      try {
        hardware = await detectHardwareCapabilities(binaries.ffmpeg.path);
      } catch {
        hardware = null;
      }
    }
    const env: RuntimeEnvironment = { binaries, hardware, detectedAt: Date.now() };
    this.envCache = env;
    return env;
  }

  /** Invalidate cached environment (call after ffmpegPath/ffprobePath changes). */
  invalidateEnvironment(): void {
    this.envCache = null;
    this.envPromise = null;
  }

  /* ---------------------------------------------------------------------- */
  /* Managed FFmpeg download                                                */
  /* ---------------------------------------------------------------------- */

  subscribeDownloadProgress(listener: DownloadProgressBroadcaster): () => void {
    this.downloadProgressListeners.add(listener);
    return () => this.downloadProgressListeners.delete(listener);
  }

  private emitDownloadProgress(event: FfmpegDownloadProgress): void {
    for (const listener of this.downloadProgressListeners) {
      try {
        listener(event);
      } catch {
        // Renderer listeners must never break the download.
      }
    }
  }

  isDownloadingFfmpeg(): boolean {
    return this.downloadInFlight;
  }

  /**
   * Download managed FFmpeg + FFprobe into `managedBinDir`, then refresh
   * environment discovery and hardware capability detection automatically.
   */
  async downloadFfmpeg(input: {
    url?: string | undefined;
    expectedSha256?: string | undefined;
  }): Promise<IpcResult<EnvDownloadFfmpegResult>> {
    if (this.disposed) return ipcErr('APP_DISPOSED', 'Application is shutting down.');
    if (this.downloadInFlight) {
      return ipcErr('DOWNLOAD_IN_PROGRESS', '托管版 FFmpeg 正在下载中，请等待完成或先取消。');
    }
    const controller = new AbortController();
    this.activeDownload = controller;
    this.downloadInFlight = true;
    try {
      const options: DownloadFfmpegOptions = {
        targetDir: this.managedBinDir,
        signal: controller.signal,
        onProgress: (event) => this.emitDownloadProgress(event),
        ...(input.url !== undefined && input.url.trim().length > 0 ? { url: input.url.trim() } : {}),
        ...(input.expectedSha256 !== undefined && input.expectedSha256.trim().length > 0
          ? { expectedSha256: input.expectedSha256.trim() }
          : {}),
        ...(this.verifyDownloadedBinaries ? { verifyBinaries: this.verifyDownloadedBinaries } : {}),
      };
      const downloaded = await this.downloadFfmpegImpl(options);
      if (controller.signal.aborted) {
        throw Object.assign(new Error('FFmpeg download was canceled.'), { name: 'AbortError' });
      }
      // Persist the managed paths when the caller has no explicit overrides, so
      // settings and future detections resolve the downloaded binaries cleanly.
      const current = this.configStore.get();
      const patch: { ffmpegPath?: string; ffprobePath?: string } = {};
      if (downloaded.ffmpeg && current.ffmpegPath.trim().length === 0) {
        patch.ffmpegPath = downloaded.ffmpeg.path;
      }
      if (downloaded.ffprobe && current.ffprobePath.trim().length === 0) {
        patch.ffprobePath = downloaded.ffprobe.path;
      }
      if (Object.keys(patch).length > 0) {
        try {
          this.configStore.update(patch);
        } catch {
          // Detection still works directly from the managed bin directory.
        }
      }
      this.invalidateEnvironment();
      const env = await this.detectEnvironment(true);
      return ipcOk({ binaries: env.binaries, hardware: env.hardware });
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'AbortError' || controller.signal.aborted) {
        return ipcErr('DOWNLOAD_CANCELED', '已取消 FFmpeg 下载。');
      }
      return ipcErr(
        'DOWNLOAD_FAILED',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (this.activeDownload === controller) this.activeDownload = null;
      this.downloadInFlight = false;
    }
  }

  /** Abort an in-flight FFmpeg download. Returns whether one was active. */
  cancelDownload(): IpcResult<{ canceled: boolean }> {
    const controller = this.activeDownload;
    if (!controller || controller.signal.aborted) return ipcOk({ canceled: false });
    controller.abort();
    return ipcOk({ canceled: true });
  }

  private async requireBinaries(): Promise<{ ffmpegPath: string; ffprobePath: string }> {
    const { binaries } = await this.detectEnvironment(false);
    if (!binaries.ffmpeg || !binaries.ffprobe) {
      const missing = [
        !binaries.ffmpeg ? 'ffmpeg' : null,
        !binaries.ffprobe ? 'ffprobe' : null,
      ].filter((value): value is string => value !== null);
      throw new Error(
        `Missing required binary: ${missing.join(', ')}. Set explicit paths in Settings or install FFmpeg on PATH.`,
      );
    }
    return { ffmpegPath: binaries.ffmpeg.path, ffprobePath: binaries.ffprobe.path };
  }

  /* ---------------------------------------------------------------------- */
  /* Media                                                                  */
  /* ---------------------------------------------------------------------- */

  async expandPaths(paths: string[]): Promise<IpcResult<{ filePaths: string[] }>> {
    try {
      const result = await expandMediaPaths(paths);
      return ipcOk({ filePaths: result.filePaths });
    } catch (error) {
      return ipcErr('MEDIA_EXPAND_FAILED', errorMessage(error));
    }
  }

  async probePaths(paths: string[]): Promise<IpcResult<MediaProbeResult>> {
    try {
      const { ffprobePath } = await this.requireBinaries();
      const files: MediaProbeSummary[] = [];
      const errors: Array<{ path: string; error: string }> = [];
      for (const rawPath of paths) {
        const filePath = path.resolve(rawPath);
        try {
          files.push(await probeMedia(ffprobePath, filePath));
        } catch (error) {
          errors.push({ path: filePath, error: errorMessage(error) });
        }
      }
      return ipcOk({ files, errors });
    } catch (error) {
      return ipcErr('PROBE_FAILED', errorMessage(error));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Planner                                                                */
  /* ---------------------------------------------------------------------- */

  private resolveProvider(providerId?: string): ProviderConfig {
    const config = this.configStore.get();
    const id = providerId ?? config.activeProviderId;
    const provider = config.providers.find((entry) => entry.id === id);
    if (!provider) throw new Error(`Unknown provider "${id}". Configure it in Settings first.`);
    return provider;
  }

  private buildClient(provider: ProviderConfig): LLMClient {
    const apiKey = this.secretStore.getApiKey(provider.id) ?? undefined;
    const runtime: { apiKey?: string; fetchImpl?: typeof fetch } = { fetchImpl: this.fetchImpl };
    if (apiKey !== undefined) runtime.apiKey = apiKey;
    return createProvider(provider.kind, provider, runtime);
  }

  async generatePlan(input: {
    files: MediaProbeSummary[];
    userPrompt: string;
    providerId?: string | undefined;
    useHardwareAccel?: boolean | undefined;
  }): Promise<IpcResult<ExecutionPlan>> {
    try {
      const provider = this.resolveProvider(input.providerId);
      const client = this.buildClient(provider);
      const { hardware } = await this.detectEnvironment(false);
      const useHardware = input.useHardwareAccel ?? this.configStore.get().useHardwareAccel;
      const effectiveHardware = useHardware ? (hardware ?? fallbackHardware(null)) : fallbackHardware(hardware);
      const plan = await generatePlan(client, {
        files: input.files,
        hardware: effectiveHardware,
        userPrompt: input.userPrompt,
      });
      return ipcOk(plan);
    } catch (error) {
      return ipcErr('PLAN_FAILED', errorMessage(error));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Output dir & preset render                                             */
  /* ---------------------------------------------------------------------- */

  resolveOutputDir(firstInputPath: string, explicitOutputDir?: string): string {
    if (explicitOutputDir && explicitOutputDir.trim().length > 0) {
      return path.resolve(explicitOutputDir.trim());
    }
    const config = this.configStore.get();
    if (config.outputDirMode === 'custom' && config.customOutputDir.trim().length > 0) {
      return path.resolve(config.customOutputDir.trim());
    }
    const subfolder = config.outputSubfolder.trim().length > 0 ? config.outputSubfolder.trim() : 'morf-output';
    return path.join(path.dirname(path.resolve(firstInputPath)), subfolder);
  }

  async renderPresetPlan(input: {
    presetId: string;
    inputPaths: string[];
    outputDir?: string | undefined;
    paramValues?: Record<string, string | number> | undefined;
    conflictPolicy?: ConflictPolicy | undefined;
  }): Promise<IpcResult<ExecutionPlan>> {
    try {
      const preset: PresetTemplate | undefined = this.presetStore.getById(input.presetId);
      if (!preset) return ipcErr('PRESET_NOT_FOUND', `Preset "${input.presetId}" was not found.`);
      const resolvedInputs = input.inputPaths.map((entry) => path.resolve(entry));
      const firstInput = resolvedInputs[0];
      if (!firstInput) return ipcErr('PRESET_RENDER_FAILED', 'At least one input file is required.');
      const outputDir = this.resolveOutputDir(firstInput, input.outputDir);
      const jobs = renderPreset(preset, resolvedInputs, outputDir, input.paramValues ?? {});
      // Guard validation without creating output directories: validates argv,
      // placeholders, and output filenames early so errors surface in review.
      for (const job of jobs) {
        validateJobSpec(job, resolvedInputs, {
          ...(input.conflictPolicy !== undefined ? { conflictPolicy: input.conflictPolicy } : {}),
        });
      }
      const warnings: string[] = [];
      if (preset.category === 'concat') {
        warnings.push('Concatenation requires inputs with matching codec parameters and formats.');
      }
      if (jobs.some((job) => job.riskLevel === 'destructive')) {
        warnings.push('This preset drops streams (-an / -vn / -sn). Review the command before running.');
      }
      const plan: ExecutionPlan = {
        mode: preset.mode,
        summary: `Preset "${preset.name}" will process ${resolvedInputs.length} file(s) into ${jobs.length} job(s).`,
        warnings,
        usedHardwareAccel: null,
        jobs,
      };
      return ipcOk(plan);
    } catch (error) {
      return ipcErr('PRESET_RENDER_FAILED', errorMessage(error));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Queue lifecycle                                                        */
  /* ---------------------------------------------------------------------- */

  subscribeQueueEvents(listener: QueueBroadcaster): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  subscribeSnapshots(listener: SnapshotBroadcaster): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  private emitSnapshot(): void {
    const snapshot = this.buildSnapshot();
    for (const listener of this.snapshotListeners) {
      try {
        listener(snapshot);
      } catch {
        // Renderer listeners must never break the queue.
      }
    }
  }

  private buildSnapshot(): QueueSnapshot {
    const activeJobs: QueueJobRecord[] = this.queue ? this.queue.list() : [];
    const jobs: QueueJobRecord[] = [...this.archivedJobs, ...activeJobs];
    const paused = this.queue ? this.queue.pausedState : this.pausedIntent;
    return {
      jobs,
      paused,
      activeCount: jobs.filter((record) => ACTIVE_STATES.has(record.state)).length,
    };
  }

  private buildRepairClient(providerId?: string): LLMClient | undefined {
    try {
      const provider = this.resolveProvider(providerId);
      return this.buildClient(provider);
    } catch {
      return undefined;
    }
  }

  private queueConfigKey(params: {
    ffmpegPath: string;
    ffprobePath: string;
    concurrency: number;
    conflictPolicy: ConflictPolicy;
    autoRepair: boolean;
    maxRepairAttempts: number;
    useHardwareAccel: boolean;
    providerId: string;
  }): string {
    return JSON.stringify(params);
  }

  private async ensureQueue(input: {
    providerId?: string;
    conflictPolicy?: ConflictPolicy;
    autoRepair?: boolean;
  }): Promise<JobQueue> {
    const { ffmpegPath, ffprobePath } = await this.requireBinaries();
    const config = this.configStore.get();
    const conflictPolicy = input.conflictPolicy ?? config.conflictPolicy;
    const autoRepair = input.autoRepair ?? config.autoRepair;
    const providerId = input.providerId ?? config.activeProviderId;
    const key = this.queueConfigKey({
      ffmpegPath,
      ffprobePath,
      concurrency: config.concurrency,
      conflictPolicy,
      autoRepair,
      maxRepairAttempts: config.maxRepairAttempts,
      useHardwareAccel: config.useHardwareAccel,
      providerId,
    });

    if (this.queue) {
      const jobs = this.queue.list();
      if (key === this.queueKey) return this.queue;
      const anyActive = jobs.some((record) => ACTIVE_STATES.has(record.state));
      if (!anyActive) {
        // Rebind settings only when nothing is running; finished history is
        // archived so the replacement queue instance keeps the full timeline.
        this.rebindQueue(key, {
          ffmpegPath,
          ffprobePath,
          conflictPolicy,
          autoRepair,
          providerId,
        });
        return this.queue as JobQueue;
      }
      return this.queue;
    }

    this.queue = await this.createQueue(key, {
      ffmpegPath,
      ffprobePath,
      conflictPolicy,
      autoRepair,
      providerId,
    });
    return this.queue;
  }

  private async createQueue(
    key: string,
    params: {
      ffmpegPath: string;
      ffprobePath: string;
      conflictPolicy: ConflictPolicy;
      autoRepair: boolean;
      providerId: string;
    },
  ): Promise<JobQueue> {
    const config = this.configStore.get();
    const repairClient = params.autoRepair ? this.buildRepairClient(params.providerId) : undefined;
    const { hardware } = await this.detectEnvironment(false);
    const options: JobQueueOptions = {
      ffmpegPath: params.ffmpegPath,
      ffprobePath: params.ffprobePath,
      concurrency: config.concurrency,
      conflictPolicy: params.conflictPolicy,
      maxRepairAttempts: config.maxRepairAttempts,
    };
    if (repairClient) options.repairClient = repairClient;
    if (hardware && config.useHardwareAccel) options.hardware = hardware;
    const queue = new JobQueue(options);
    if (this.pausedIntent) queue.pause();
    this.attachQueueListeners(queue, key, repairClient);
    return queue;
  }

  private attachQueueListeners(queue: JobQueue, key: string, repairClient: LLMClient | undefined): void {
    if (this.queueUnsubscribe) this.queueUnsubscribe();
    this.queueUnsubscribe = queue.onEvent((event) => {
      for (const listener of this.eventListeners) {
        try {
          listener(event);
        } catch {
          // ignore
        }
      }
      if (event.type === 'state' || event.type === 'verification' || event.type === 'error') {
        this.emitSnapshot();
      }
    });
    this.queueKey = key;
    void repairClient;
  }

  private rebindQueue(
    key: string,
    params: {
      ffmpegPath: string;
      ffprobePath: string;
      conflictPolicy: ConflictPolicy;
      autoRepair: boolean;
      providerId: string;
    },
  ): void {
    // Settings changed while idle: archive the finished records, drop the old
    // instance (no active children), and create a fresh one using cached env.
    const previous = this.queue;
    if (previous) {
      const finished = previous.list().filter((record) => !ACTIVE_STATES.has(record.state));
      if (finished.length > 0) {
        const known = new Set(this.archivedJobs.map((record) => record.id));
        this.archivedJobs = [
          ...this.archivedJobs,
          ...finished.filter((record) => !known.has(record.id)),
        ];
      }
      if (this.queueUnsubscribe) this.queueUnsubscribe();
      this.queue = null;
      this.queueKey = '';
      try {
        previous.dispose();
      } catch {
        // ignore
      }
    }
    const config = this.configStore.get();
    const repairClient = params.autoRepair ? this.buildRepairClient(params.providerId) : undefined;
    const options: JobQueueOptions = {
      ffmpegPath: params.ffmpegPath,
      ffprobePath: params.ffprobePath,
      concurrency: config.concurrency,
      conflictPolicy: params.conflictPolicy,
      maxRepairAttempts: config.maxRepairAttempts,
    };
    if (repairClient) options.repairClient = repairClient;
    const hardware = this.envCache?.hardware ?? null;
    if (hardware && config.useHardwareAccel) options.hardware = hardware;
    const queue = new JobQueue(options);
    if (this.pausedIntent) queue.pause();
    this.attachQueueListeners(queue, key, repairClient);
    this.queue = queue;
    this.emitSnapshot();
  }

  async enqueue(input: {
    plan: ExecutionPlan;
    inputPaths: string[];
    outputDir?: string | undefined;
    conflictPolicy?: ConflictPolicy | undefined;
    autoRepair?: boolean | undefined;
    providerId?: string | undefined;
  }): Promise<IpcResult<QueueEnqueueResult>> {
    try {
      if (this.disposed) return ipcErr('QUEUE_DISPOSED', 'Application is shutting down.');
      const inputPaths = input.inputPaths.map((entry) => path.resolve(entry));
      const queue = await this.ensureQueue({
        ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
        ...(input.conflictPolicy !== undefined ? { conflictPolicy: input.conflictPolicy } : {}),
        ...(input.autoRepair !== undefined ? { autoRepair: input.autoRepair } : {}),
      });
      const firstInput = inputPaths[0];
      if (!firstInput) return ipcErr('ENQUEUE_FAILED', 'At least one input path is required.');
      const outputDir = this.resolveOutputDir(firstInput, input.outputDir);
      // Validate the whole plan up front so a bad job never leaves a partial
      // enqueue behind: duplicate ids, guard violations, and placeholder errors
      // are all rejected before the first job is queued.
      const seenIds = new Set<string>();
      for (const job of input.plan.jobs) {
        if (seenIds.has(job.id)) {
          return ipcErr('ENQUEUE_FAILED', `Plan contains duplicate job id "${job.id}".`);
        }
        seenIds.add(job.id);
        if (queue.getJob(job.id)) {
          return ipcErr('ENQUEUE_FAILED', `Job id "${job.id}" is already in the queue.`);
        }
        validateJobSpec(job, inputPaths, {
          ...(input.conflictPolicy !== undefined ? { conflictPolicy: input.conflictPolicy } : {}),
        });
      }
      const jobIds: string[] = [];
      for (const job of input.plan.jobs) {
        // A fresh job with an id previously archived replaces the archived
        // record so snapshots never contain duplicate ids.
        if (this.archivedJobs.some((record) => record.id === job.id)) {
          this.archivedJobs = this.archivedJobs.filter((record) => record.id !== job.id);
        }
        queue.enqueue({
          job,
          inputPaths,
          outputDir,
        });
        this.jobProviders.set(job.id, input.providerId ?? this.configStore.get().activeProviderId);
        jobIds.push(job.id);
      }
      this.emitSnapshot();
      return ipcOk({ jobIds });
    } catch (error) {
      return ipcErr('ENQUEUE_FAILED', errorMessage(error));
    }
  }

  async cancel(jobId?: string): Promise<IpcResult<{ canceled: boolean }>> {
    if (!this.queue) return ipcOk({ canceled: false });
    try {
      if (jobId) {
        const record = this.queue.getJob(jobId);
        if (!record) return ipcOk({ canceled: false });
        const wasActive = ACTIVE_STATES.has(record.state);
        this.queue.cancelJob(jobId);
        this.emitSnapshot();
        return ipcOk({ canceled: wasActive });
      }
      const hasAny = this.queue.list().some((record) => ACTIVE_STATES.has(record.state));
      this.queue.cancelAll();
      this.emitSnapshot();
      return ipcOk({ canceled: hasAny });
    } catch (error) {
      return ipcErr('CANCEL_FAILED', errorMessage(error));
    }
  }

  async retry(jobId: string): Promise<IpcResult<{ retried: boolean }>> {
    if (!this.queue) return ipcOk({ retried: false });
    try {
      if (this.queue.getJob(jobId)) {
        this.queue.retryJob(jobId);
      } else {
        // Record may live in the idle-rebind archive; re-enqueue it fresh.
        const archived = this.archivedJobs.find((record) => record.id === jobId);
        if (!archived || (archived.state !== 'failed' && archived.state !== 'canceled')) {
          return ipcOk({ retried: false });
        }
        this.archivedJobs = this.archivedJobs.filter((record) => record.id !== jobId);
        this.queue.enqueue({
          job: archived.job,
          inputPaths: archived.inputPaths,
          outputDir: archived.outputDir,
          inputSummaries: archived.inputSummaries,
        });
        this.emitSnapshot();
        return ipcOk({ retried: true });
      }
      this.emitSnapshot();
      return ipcOk({ retried: true });
    } catch (error) {
      return ipcErr('RETRY_FAILED', errorMessage(error));
    }
  }

  async pause(): Promise<IpcResult<QueueSnapshot>> {
    this.pausedIntent = true;
    if (this.queue) this.queue.pause();
    this.emitSnapshot();
    return ipcOk(this.buildSnapshot());
  }

  async resume(): Promise<IpcResult<QueueSnapshot>> {
    this.pausedIntent = false;
    if (this.queue) this.queue.resume();
    this.emitSnapshot();
    return ipcOk(this.buildSnapshot());
  }

  async clearFinished(): Promise<IpcResult<QueueSnapshot>> {
    if (!this.queue) return ipcOk({ jobs: [], paused: false, activeCount: 0 });
    if (this.queue.list().some((record) => ACTIVE_STATES.has(record.state))) {
      return ipcErr('QUEUE_BUSY', 'Cannot clear the queue while jobs are still active.');
    }
    if (this.queueUnsubscribe) {
      this.queueUnsubscribe();
      this.queueUnsubscribe = null;
    }
    try {
      this.queue.dispose();
    } catch {
      // ignore
    }
    this.queue = null;
    this.queueKey = '';
    this.jobProviders.clear();
    this.archivedJobs = [];
    this.emitSnapshot();
    return ipcOk(this.buildSnapshot());
  }

  snapshot(): IpcResult<QueueSnapshot> {
    return ipcOk(this.buildSnapshot());
  }

  /* ---------------------------------------------------------------------- */
  /* Manual repair                                                          */
  /* ---------------------------------------------------------------------- */

  async repair(jobId: string): Promise<IpcResult<PlanRepairResult>> {
    try {
      if (!this.queue) return ipcErr('REPAIR_FAILED', 'No queue is active.');
      const record = this.queue.getJob(jobId);
      if (!record) return ipcErr('REPAIR_NOT_FOUND', `Unknown job id "${jobId}".`);
      const providerId = this.jobProviders.get(jobId) ?? this.configStore.get().activeProviderId;
      const client = this.buildRepairClient(providerId);
      if (!client) return ipcErr('REPAIR_FAILED', 'No LLM provider is configured for repair.');
      const { ffprobePath } = await this.requireBinaries();
      const { hardware } = await this.detectEnvironment(false);
      const inputs: MediaProbeSummary[] = [];
      for (const inputPath of record.inputPaths) {
        try {
          inputs.push(await probeMedia(ffprobePath, inputPath));
        } catch {
          // Repair context is best-effort.
        }
      }
      let resolvedArgv: string[] = record.job.argv;
      try {
        const guarded: GuardedJob = await validateAndResolveJob(record.job, record.inputPaths, record.outputDir, {
          conflictPolicy: 'overwrite',
        });
        resolvedArgv = guarded.resolvedArgv;
      } catch {
        // Fall back to the raw argv.
      }
      const rawStderr = record.stderrTail.join('\n') || record.error || '';
      const proposal: RepairProposal = await proposeRepair(client, {
        job: record.job,
        resolvedArgv,
        rawStderr,
        inputs,
        hardware: hardware ?? fallbackHardware(null),
      });
      return ipcOk({ jobId, proposal });
    } catch (error) {
      return ipcErr('REPAIR_FAILED', errorMessage(error));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Settings: provider connectivity helpers                                */
  /* ---------------------------------------------------------------------- */

  async testProvider(providerId: string): Promise<IpcResult<SettingsTestProviderResult>> {
    const started = Date.now();
    try {
      const provider = this.configStore.get().providers.find((entry) => entry.id === providerId);
      if (!provider) {
        return ipcOk({ reachable: false, latencyMs: 0, message: `Provider "${providerId}" is not configured.` });
      }
      const base = provider.baseUrl.replace(/\/+$/, '');
      const apiKey = this.secretStore.getApiKey(provider.id);
      const controller = new AbortController();
      const timeoutMs = Math.min(provider.timeoutMs ?? 15_000, 15_000);
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let url: string;
        const headers: Record<string, string> = {};
        switch (provider.kind) {
          case 'ollama':
            url = `${base}/api/tags`;
            break;
          case 'openai-compatible':
            url = `${base}/models`;
            if (apiKey) headers.authorization = `Bearer ${apiKey}`;
            break;
          case 'anthropic':
            url = `${base}/v1/models`;
            if (apiKey) headers['x-api-key'] = apiKey;
            headers['anthropic-version'] = '2023-06-01';
            break;
          case 'gemini': {
            const model = provider.model.replace(/^models\//, '');
            url = `${base}/models/${model}${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}`;
            break;
          }
        }
        const response = await this.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
        const latencyMs = Date.now() - started;
        if (response.ok) {
          return ipcOk({ reachable: true, latencyMs, message: `Reachable (HTTP ${response.status}).` });
        }
        return ipcOk({
          reachable: false,
          latencyMs,
          message: `Provider responded with HTTP ${response.status}. Check base URL, model, and API key.`,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      const latencyMs = Date.now() - started;
      const message = (error as Error).name === 'AbortError' ? 'Connection timed out.' : errorMessage(error);
      return ipcOk({ reachable: false, latencyMs, message });
    }
  }

  async listOllamaModels(baseUrlOverride?: string): Promise<IpcResult<SettingsListOllamaModelsResult>> {
    try {
      let baseUrl = baseUrlOverride?.trim();
      if (!baseUrl) {
        const ollama = this.configStore.get().providers.find((provider) => provider.kind === 'ollama');
        baseUrl = ollama?.baseUrl ?? 'http://127.0.0.1:11434';
      }
      const url = `${baseUrl.replace(/\/+$/, '')}/api/tags`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await this.fetchImpl(url, { method: 'GET', signal: controller.signal });
        if (!response.ok) {
          return ipcErr('OLLAMA_UNAVAILABLE', `Ollama responded with HTTP ${response.status}.`);
        }
        const json = (await response.json()) as { models?: Array<{ name?: string; model?: string }> };
        const models = (json.models ?? [])
          .map((entry) => entry.name ?? entry.model ?? '')
          .filter((name) => name.length > 0)
          .sort((a, b) => a.localeCompare(b));
        return ipcOk({ models });
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return ipcErr('OLLAMA_UNAVAILABLE', errorMessage(error));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Shutdown                                                               */
  /* ---------------------------------------------------------------------- */

  /** Cancel active jobs and clear child processes before the app quits. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.activeDownload) {
      try {
        this.activeDownload.abort();
      } catch {
        // ignore
      }
      this.activeDownload = null;
    }
    this.downloadProgressListeners.clear();
    if (this.queueUnsubscribe) {
      try {
        this.queueUnsubscribe();
      } catch {
        // ignore
      }
      this.queueUnsubscribe = null;
    }
    if (this.queue) {
      try {
        this.queue.dispose();
      } catch {
        // ignore
      }
      this.queue = null;
    }
    this.eventListeners.clear();
    this.snapshotListeners.clear();
    this.jobProviders.clear();
    this.archivedJobs = [];
  }

  /** Exposed for tests/verification: confirm a produced output probes cleanly. */
  async verifyOutput(outputPath: string): Promise<boolean> {
    try {
      const { ffprobePath } = await this.requireBinaries();
      const result = await verifyOutputMedia(ffprobePath, outputPath);
      return result.valid;
    } catch {
      return false;
    }
  }
}
