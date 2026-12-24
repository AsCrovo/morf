import { create } from 'zustand';

import type {
  AppConfig,
  BinaryDiscoveryResult,
  ConflictPolicy,
  ExecutionPlan,
  FfmpegDownloadProgress,
  HardwareCapabilityReport,
  MediaProbeSummary,
  PresetTemplate,
  QueueEvent,
  QueueJobRecord,
  SettingsView,
  ThemeMode,
} from '../../../shared/channels';
import { withConfigDefaults } from '../../../shared/channels';
import { getMorfApi } from '../bridge/tauri-api';
import {
  isActiveQueueState,
  shouldAutoClearMediaPoolOnComplete,
  shouldScheduleAutoClear,
} from '../lib/queue-auto-clear';
import { defaultPresetParams, formatPresetPrompt, presetNeedsDurations } from '../presets';

export type NoticeTone = 'info' | 'success' | 'warning' | 'error';

export interface Notice {
  id: number;
  tone: NoticeTone;
  message: string;
}

export interface JobLogLine {
  timestamp: string;
  channel: 'stdout' | 'stderr' | 'info' | 'error';
  text: string;
}

export interface ProviderTestResult {
  providerId: string;
  reachable: boolean;
  latencyMs: number;
  message: string;
  testedAt: string;
}

export interface EnvironmentState {
  binaries: BinaryDiscoveryResult | null;
  hardware: HardwareCapabilityReport | null;
  loading: boolean;
  error: string | null;
  lastDetectedAt: number | null;
  download: FfmpegDownloadState;
}

export interface FfmpegDownloadState {
  active: boolean;
  progress: FfmpegDownloadProgress | null;
  error: string | null;
}

export interface MediaPoolState {
  files: MediaProbeSummary[];
  probing: boolean;
  error: string | null;
}

export interface PromptState {
  userPrompt: string;
  isPlanning: boolean;
  activePlan: ExecutionPlan | null;
  planError: string | null;
  editingCommandJobId: string | null;
  draftArgv: string[];
  /** Conflict policy override for the next enqueue. */
  conflictPolicy: ConflictPolicy | null;
}

export interface QueueState {
  jobs: QueueJobRecord[];
  selectedJobId: string | null;
  paused: boolean;
  activeCount: number;
  enqueuing: boolean;
  logs: Record<string, JobLogLine[]>;
}

export interface PresetState {
  presets: PresetTemplate[];
  builtinIds: string[];
  selectedPresetId: string | null;
  paramValues: Record<string, string | number>;
  loading: boolean;
  error: string | null;
  /** Initial draft when the drawer opens in editor/create mode. */
  editorDraft: PresetTemplate | null;
  /** Editor mode: `create` = brand new, `edit` = editing a custom preset. */
  editorMode: 'create' | 'edit' | null;
}

export interface SettingsState {
  loaded: boolean;
  config: AppConfig | null;
  apiKeys: Record<string, string | null>;
  safeStorageAvailable: boolean;
  saving: boolean;
  error: string | null;
  providerTest: ProviderTestResult | null;
  testingProviderId: string | null;
  ollamaModels: string[];
  ollamaModelsLoading: boolean;
  ollamaError: string | null;
}

export interface UiState {
  presetsOpen: boolean;
  settingsOpen: boolean;
  logsJobId: string | null;
  theme: ThemeMode;
  /** Monotonic counter bumped when a caller wants to focus the PromptConsole textarea. */
  promptFocusRequest: number;
}

export interface MorfStoreState {
  environment: EnvironmentState;
  media: MediaPoolState;
  prompt: PromptState;
  queue: QueueState;
  presets: PresetState;
  settings: SettingsState;
  ui: UiState;
  notices: Notice[];
  bootstrapped: boolean;

  bootstrap: () => Promise<void>;
  refreshEnvironment: (forceRefresh?: boolean) => Promise<void>;
  downloadFfmpeg: () => Promise<void>;
  cancelFfmpegDownload: () => Promise<void>;
  handleDownloadProgress: (event: FfmpegDownloadProgress) => void;

  addPaths: (paths: string[]) => Promise<void>;
  pickFiles: () => Promise<void>;
  pickFolder: () => Promise<void>;
  removeMedia: (filePath: string) => void;
  clearMedia: () => void;

  setUserPrompt: (value: string) => void;
  generatePlan: () => Promise<void>;
  cancelPlanGeneration: () => Promise<void>;
  clearPlan: () => void;
  startEditCommand: (jobId: string, argv: string[]) => void;
  updateDraftArgv: (argv: string[]) => void;
  cancelEditCommand: () => void;
  applyEditedCommand: (jobId: string) => void;
  removePlanJob: (jobId: string) => void;
  setConflictPolicy: (policy: ConflictPolicy | null) => void;

  enqueuePlan: () => Promise<void>;
  cancelJob: (jobId?: string) => Promise<void>;
  retryJob: (jobId: string) => Promise<void>;
  pauseQueue: () => Promise<void>;
  resumeQueue: () => Promise<void>;
  clearFinishedJobs: () => Promise<void>;
  clearSucceededJobs: () => Promise<void>;
  selectJob: (jobId: string | null) => void;
  repairJob: (jobId: string) => Promise<void>;

  loadPresets: () => Promise<void>;
  selectPreset: (presetId: string | null) => void;
  setPresetParam: (key: string, value: string | number) => void;
  resetPresetParams: (presetId?: string) => void;
  savePreset: (preset: PresetTemplate) => Promise<boolean>;
  deletePreset: (id: string) => Promise<boolean>;
  exportPresets: (ids?: string[]) => Promise<string | null>;
  importPresets: (json: string) => Promise<boolean>;
  exportPresetsToFile: (ids?: string[]) => Promise<string | null>;
  importPresetsFromFile: () => Promise<boolean>;
  renderSelectedPreset: () => Promise<void>;
  promptSelectedPreset: () => void;
  openPresetEditor: (mode: 'create' | 'edit', draft?: PresetTemplate | null) => void;
  closePresetEditor: () => void;
  requestPromptFocus: () => void;

  loadSettings: () => Promise<void>;
  updateSettings: (patch: Partial<AppConfig>) => Promise<void>;
  setApiKey: (providerId: string, apiKey: string) => Promise<boolean>;
  deleteApiKey: (providerId: string) => Promise<boolean>;
  testProvider: (providerId: string) => Promise<void>;
  loadOllamaModels: (baseUrl?: string) => Promise<void>;

  setPresetsOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  openLogs: (jobId: string) => void;
  closeLogs: () => void;
  setTheme: (theme: ThemeMode) => void;
  applyTheme: () => void;

  pushNotice: (tone: NoticeTone, message: string) => void;
  dismissNotice: (id: number) => void;

  handleQueueEvent: (event: QueueEvent) => void;
  handleQueueSnapshot: (jobs: QueueJobRecord[], paused: boolean, activeCount: number) => void;
}

let noticeSequence = 0;
let queueUnsubscribe: (() => void) | null = null;
let snapshotUnsubscribe: (() => void) | null = null;
let downloadProgressUnsubscribe: (() => void) | null = null;
let autoClearTimer: number | null = null;
/** Brief delay so the user sees completion + output filename before rows vanish. */
const AUTO_CLEAR_DELAY_MS = 1500;

/**
 * Schedule a debounced auto-clear of `succeeded` jobs. Only succeeded jobs are
 * ever removed; failed / canceled / active jobs remain inspectable and
 * retryable. Succeeded jobs still serving as a dependency for a running/failed
 * chain job are preserved by the backend `clear_succeeded` implementation.
 */
function scheduleAutoClear(): void {
  if (typeof window === 'undefined' || !window.morf) return;
  if (autoClearTimer !== null) {
    window.clearTimeout(autoClearTimer);
  }
  autoClearTimer = window.setTimeout(() => {
    autoClearTimer = null;
    const state = useMorfStore.getState();
    if (!state.settings.config?.autoClearCompleted) return;
    const hasSucceeded = state.queue.jobs.some((job) => job.state === 'succeeded');
    if (!hasSucceeded) return;
    void state.clearSucceededJobs();
  }, AUTO_CLEAR_DELAY_MS);
}

function api(): Window['morf'] {
  if (typeof window === 'undefined') {
    throw new Error('Morf desktop bridge is unavailable outside a browser window.');
  }
  const bridge = window.morf ?? getMorfApi();
  if (!bridge) {
    throw new Error('Morf desktop bridge is unavailable. Run inside the Tauri desktop app.');
  }
  return bridge;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function applyThemeToDocument(theme: ThemeMode): 'dark' | 'light' {
  const resolved: 'dark' | 'light' =
    theme === 'system'
      ? typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark'
      : theme;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset['theme'] = resolved;
  }
  return resolved;
}

export const useMorfStore = create<MorfStoreState>((set, get) => ({
  environment: {
    binaries: null,
    hardware: null,
    loading: false,
    error: null,
    lastDetectedAt: null,
    download: { active: false, progress: null, error: null },
  },
  media: { files: [], probing: false, error: null },
  prompt: {
    userPrompt: '',
    isPlanning: false,
    activePlan: null,
    planError: null,
    editingCommandJobId: null,
    draftArgv: [],
    conflictPolicy: null,
  },
  queue: {
    jobs: [],
    selectedJobId: null,
    paused: false,
    activeCount: 0,
    enqueuing: false,
    logs: {},
  },
  presets: {
    presets: [],
    builtinIds: [],
    selectedPresetId: null,
    paramValues: {},
    loading: false,
    error: null,
    editorDraft: null,
    editorMode: null,
  },
  settings: {
    loaded: false,
    config: null,
    apiKeys: {},
    safeStorageAvailable: false,
    saving: false,
    error: null,
    providerTest: null,
    testingProviderId: null,
    ollamaModels: [],
    ollamaModelsLoading: false,
    ollamaError: null,
  },
  ui: {
    presetsOpen: false,
    settingsOpen: false,
    logsJobId: null,
    theme: 'dark',
    promptFocusRequest: 0,
  },
  notices: [],
  bootstrapped: false,

  /* ---------------------------------------------------------------------- */
  /* Bootstrap & environment                                                */
  /* ---------------------------------------------------------------------- */

  bootstrap: async () => {
    if (get().bootstrapped) return;
    if (typeof window === 'undefined' || !window.morf) return;
    set({ bootstrapped: true });
    const bridge = api();

    if (!queueUnsubscribe) {
      queueUnsubscribe = bridge.queue.onEvent((event) => {
        get().handleQueueEvent(event);
      });
    }
    if (!snapshotUnsubscribe) {
      snapshotUnsubscribe = bridge.queue.onSnapshot((snapshot) => {
        get().handleQueueSnapshot(snapshot.jobs, snapshot.paused, snapshot.activeCount);
      });
    }
    if (!downloadProgressUnsubscribe) {
      downloadProgressUnsubscribe = bridge.env.onDownloadProgress((event) => {
        get().handleDownloadProgress(event);
      });
    }
    if (typeof window !== 'undefined' && window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
        if (get().ui.theme === 'system') get().applyTheme();
      });
    }

    await Promise.all([
      get().refreshEnvironment(false),
      get().loadSettings(),
      get().loadPresets(),
      (async () => {
        const result = await bridge.queue.snapshot();
        if (result.ok) {
          get().handleQueueSnapshot(result.data.jobs, result.data.paused, result.data.activeCount);
        }
      })(),
    ]);
    get().applyTheme();
  },

  refreshEnvironment: async (forceRefresh = false) => {
    if (typeof window === 'undefined' || !window.morf) return;
    set((state) => ({ environment: { ...state.environment, loading: true, error: null } }));
    try {
      const result = await api().env.detect({ forceRefresh });
      if (!result.ok) {
        set((state) => ({
          environment: { ...state.environment, loading: false, error: result.error.message },
        }));
        return;
      }
      set((state) => ({
        environment: {
          ...state.environment,
          binaries: result.data.binaries,
          hardware: result.data.hardware,
          loading: false,
          error: null,
          lastDetectedAt: Date.now(),
        },
      }));
    } catch (error) {
      set((state) => ({ environment: { ...state.environment, loading: false, error: errText(error) } }));
    }
  },

  handleDownloadProgress: (event: FfmpegDownloadProgress) => {
    set((state) => {
      if (event.stage === 'error') {
        return {
          environment: {
            ...state.environment,
            download: { active: false, progress: event, error: event.message },
          },
        };
      }
      return {
        environment: {
          ...state.environment,
          download: {
            active: event.stage === 'done' ? false : true,
            progress: event,
            error: null,
          },
        },
      };
    });
  },

  downloadFfmpeg: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    if (get().environment.download.active) return;
    set((state) => ({
      environment: {
        ...state.environment,
        download: {
          active: true,
          progress: {
            stage: 'downloading',
            percent: 0,
            receivedBytes: 0,
            totalBytes: null,
            message: '准备下载托管版 FFmpeg…',
          },
          error: null,
        },
      },
    }));
    try {
      const result = await api().env.downloadFfmpeg({});
      if (!result.ok) {
        if (result.error.code === 'DOWNLOAD_CANCELED') {
          set((state) => ({
            environment: {
              ...state.environment,
              download: { active: false, progress: null, error: null },
            },
          }));
          get().pushNotice('info', '已取消 FFmpeg 下载。');
          return;
        }
        set((state) => ({
          environment: {
            ...state.environment,
            download: {
              active: false,
              progress: state.environment.download.progress,
              error: result.error.message,
            },
          },
        }));
        get().pushNotice('error', `下载 FFmpeg 失败：${result.error.message}`);
        return;
      }
      set((state) => ({
        environment: {
          ...state.environment,
          binaries: result.data.binaries,
          hardware: result.data.hardware,
          loading: false,
          error: null,
          lastDetectedAt: Date.now(),
          download: {
            active: false,
            progress: {
              stage: 'done',
              percent: 100,
              receivedBytes: state.environment.download.progress?.receivedBytes ?? 0,
              totalBytes: state.environment.download.progress?.totalBytes ?? null,
              message: '托管版 FFmpeg 已就绪。',
            },
            error: null,
          },
        },
      }));
      get().pushNotice('success', '托管版 FFmpeg 与 FFprobe 下载并验证完成。');
      // Refresh settings so the managed binary paths show up in the drawers.
      await get().loadSettings();
    } catch (error) {
      const message = errText(error);
      set((state) => ({
        environment: {
          ...state.environment,
          download: {
            active: false,
            progress: state.environment.download.progress,
            error: message,
          },
        },
      }));
      get().pushNotice('error', `下载 FFmpeg 失败：${message}`);
    }
  },

  cancelFfmpegDownload: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    try {
      const result = await api().env.cancelDownload();
      if (result.ok && result.data.canceled) {
        get().pushNotice('info', '正在取消 FFmpeg 下载…');
      }
    } catch (error) {
      get().pushNotice('error', errText(error));
    }
  },

  /* ---------------------------------------------------------------------- */
  /* Media pool                                                             */
  /* ---------------------------------------------------------------------- */

  addPaths: async (paths: string[]) => {
    if (typeof window === 'undefined' || !window.morf) return;
    if (paths.length === 0) return;
    set((state) => ({ media: { ...state.media, probing: true, error: null } }));
    try {
      const expanded = await api().media.expandPaths({ paths });
      if (!expanded.ok) {
        set((state) => ({ media: { ...state.media, probing: false, error: expanded.error.message } }));
        return;
      }
      const already = new Set(get().media.files.map((file) => file.path.toLowerCase()));
      const candidates = expanded.data.filePaths.filter((entry) => !already.has(entry.toLowerCase()));
      if (candidates.length === 0) {
        set((state) => ({ media: { ...state.media, probing: false } }));
        if (expanded.data.filePaths.length > 0) {
          get().pushNotice('info', '所选文件已在媒体池中。');
        } else {
          get().pushNotice('warning', '所选路径中未发现受支持的媒体文件。');
        }
        return;
      }
      const probed = await api().media.probe({ paths: candidates });
      if (!probed.ok) {
        set((state) => ({ media: { ...state.media, probing: false, error: probed.error.message } }));
        return;
      }
      const known = new Set(get().media.files.map((file) => file.path.toLowerCase()));
      const added = probed.data.files.filter((file) => !known.has(file.path.toLowerCase()));
      set((state) => ({
        media: {
          files: [...state.media.files, ...added],
          probing: false,
          error: probed.data.errors.length > 0 ? `${probed.data.errors.length} 个文件探测失败。` : null,
        },
      }));
      if (probed.data.errors.length > 0) {
        get().pushNotice('warning', `${probed.data.errors.length} 个文件无法探测元数据。`);
      }
    } catch (error) {
      set((state) => ({ media: { ...state.media, probing: false, error: errText(error) } }));
    }
  },

  pickFiles: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    try {
      const result = await api().shell.pickFiles();
      if (result.ok && result.data.paths.length > 0) {
        await get().addPaths(result.data.paths);
      }
    } catch (error) {
      get().pushNotice('error', errText(error));
    }
  },

  pickFolder: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    try {
      const result = await api().shell.pickFolder();
      if (result.ok && result.data.path) {
        await get().addPaths([result.data.path]);
      }
    } catch (error) {
      get().pushNotice('error', errText(error));
    }
  },

  removeMedia: (filePath: string) => {
    set((state) => ({
      media: { ...state.media, files: state.media.files.filter((file) => file.path !== filePath) },
      // Clear a plan that referenced the removed file so indices stay honest.
      prompt: { ...state.prompt, activePlan: null, planError: null },
    }));
  },

  clearMedia: () => {
    set((state) => ({
      media: { ...state.media, files: [], error: null },
      prompt: { ...state.prompt, activePlan: null, planError: null },
    }));
  },

  /* ---------------------------------------------------------------------- */
  /* Prompt & planning                                                      */
  /* ---------------------------------------------------------------------- */

  setUserPrompt: (value: string) => {
    set((state) => ({ prompt: { ...state.prompt, userPrompt: value } }));
  },

  generatePlan: async () => {
    const state = get();
    const userPrompt = state.prompt.userPrompt.trim();
    if (userPrompt.length === 0) {
      get().pushNotice('warning', '请先描述你希望如何处理当前媒体文件。');
      return;
    }
    if (state.media.files.length === 0) {
      get().pushNotice('warning', '请先向媒体池添加需要处理的媒体文件。');
      return;
    }
    if (typeof window === 'undefined' || !window.morf) return;
    set((s) => ({ prompt: { ...s.prompt, isPlanning: true, planError: null } }));
    try {
      const useHardwareAccel = state.settings.config?.useHardwareAccel;
      const result = await api().plan.generate({
        files: state.media.files,
        userPrompt,
        ...(useHardwareAccel !== undefined ? { useHardwareAccel } : {}),
      });
      if (!result.ok) {
        if (result.error.code === 'PLAN_CANCELED') {
          // Calm info notice, never a red error toast; keep the user prompt.
          set((s) => ({ prompt: { ...s.prompt, isPlanning: false, planError: null } }));
          get().pushNotice('info', '已中止本次方案生成');
          return;
        }
        set((s) => ({ prompt: { ...s.prompt, isPlanning: false, planError: result.error.message } }));
        return;
      }
      set((s) => ({
        prompt: {
          ...s.prompt,
          isPlanning: false,
          activePlan: result.data,
          planError: null,
          editingCommandJobId: null,
          draftArgv: [],
        },
      }));
      if (get().settings.config?.executionMode === 'auto') {
        await get().enqueuePlan();
      }
    } catch (error) {
      set((s) => ({ prompt: { ...s.prompt, isPlanning: false, planError: errText(error) } }));
    }
  },

  cancelPlanGeneration: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    try {
      const result = await api().plan.cancel();
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return;
      }
      // Reset immediately so the button state responds even if the in-flight
      // promise settles slightly later.
      set((s) => ({ prompt: { ...s.prompt, isPlanning: false, planError: null } }));
      if (result.data.canceled) {
        get().pushNotice('info', '已中止本次方案生成');
      } else {
        get().pushNotice('info', '当前没有正在进行的方案生成任务');
      }
    } catch (error) {
      set((s) => ({ prompt: { ...s.prompt, isPlanning: false } }));
      get().pushNotice('error', errText(error));
    }
  },

  clearPlan: () => {
    set((s) => ({
      prompt: {
        ...s.prompt,
        activePlan: null,
        planError: null,
        editingCommandJobId: null,
        draftArgv: [],
      },
    }));
  },

  startEditCommand: (jobId: string, argv: string[]) => {
    set((s) => ({
      prompt: { ...s.prompt, editingCommandJobId: jobId, draftArgv: [...argv] },
    }));
  },

  updateDraftArgv: (argv: string[]) => {
    set((s) => ({ prompt: { ...s.prompt, draftArgv: [...argv] } }));
  },

  cancelEditCommand: () => {
    set((s) => ({ prompt: { ...s.prompt, editingCommandJobId: null, draftArgv: [] } }));
  },

  applyEditedCommand: (jobId: string) => {
    set((s) => {
      const plan = s.prompt.activePlan;
      if (!plan) return {};
      const nextJobs = plan.jobs.map((job) =>
        job.id === jobId ? { ...job, argv: [...s.prompt.draftArgv] } : job,
      );
      return {
        prompt: {
          ...s.prompt,
          activePlan: { ...plan, jobs: nextJobs },
          editingCommandJobId: null,
          draftArgv: [],
        },
      };
    });
  },

  removePlanJob: (jobId: string) => {
    set((s) => {
      const plan = s.prompt.activePlan;
      if (!plan) return {};
      // Jobs reference input indices, so removing a job does not invalidate
      // the remaining plan; keep at least one job in the plan.
      const nextJobs = plan.jobs.filter((job) => job.id !== jobId);
      return {
        prompt: {
          ...s.prompt,
          activePlan: nextJobs.length > 0 ? { ...plan, jobs: nextJobs } : null,
        },
      };
    });
  },

  setConflictPolicy: (policy: ConflictPolicy | null) => {
    set((s) => ({ prompt: { ...s.prompt, conflictPolicy: policy } }));
  },

  /* ---------------------------------------------------------------------- */
  /* Queue                                                                  */
  /* ---------------------------------------------------------------------- */

  enqueuePlan: async () => {
    const state = get();
    const plan = state.prompt.activePlan;
    if (!plan) return;
    if (typeof window === 'undefined' || !window.morf) return;
    const inputPaths = state.media.files.map((file) => file.path);
    if (inputPaths.length === 0) {
      get().pushNotice('warning', '媒体池为空，无法加入任务队列。');
      return;
    }
    set((s) => ({ queue: { ...s.queue, enqueuing: true } }));
    try {
      const result = await api().queue.enqueue({
        plan,
        inputPaths,
        ...(state.prompt.conflictPolicy !== null ? { conflictPolicy: state.prompt.conflictPolicy } : {}),
      });
      if (!result.ok) {
        set((s) => ({ queue: { ...s.queue, enqueuing: false } }));
        get().pushNotice('error', result.error.message);
        return;
      }
      set((s) => ({
        queue: { ...s.queue, enqueuing: false },
        prompt: { ...s.prompt, activePlan: null, planError: null },
      }));
      const firstId = result.data.jobIds[0];
      if (firstId) {
        set((s) => ({ queue: { ...s.queue, selectedJobId: s.queue.selectedJobId ?? firstId } }));
      }
      get().pushNotice('success', `已将 ${result.data.jobIds.length} 个任务加入队列。`);
    } catch (error) {
      set((s) => ({ queue: { ...s.queue, enqueuing: false } }));
      get().pushNotice('error', errText(error));
    }
  },

  cancelJob: async (jobId?: string) => {
    if (typeof window === 'undefined' || !window.morf) return;
    const result = await api().queue.cancel(jobId ? { jobId } : {});
    if (!result.ok) {
      get().pushNotice('error', result.error.message);
      return;
    }
    if (!result.data.canceled) {
      get().pushNotice('info', '当前没有可取消的任务。');
    }
  },

  retryJob: async (jobId: string) => {
    if (typeof window === 'undefined' || !window.morf) return;
    const result = await api().queue.retry({ jobId });
    if (!result.ok) {
      get().pushNotice('error', result.error.message);
    } else if (!result.data.retried) {
      get().pushNotice('info', '该任务当前状态不支持重试。');
    }
  },

  pauseQueue: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    const result = await api().queue.pause();
    if (result.ok) {
      get().handleQueueSnapshot(result.data.jobs, result.data.paused, result.data.activeCount);
    }
  },

  resumeQueue: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    const result = await api().queue.resume();
    if (result.ok) {
      get().handleQueueSnapshot(result.data.jobs, result.data.paused, result.data.activeCount);
    }
  },

  clearFinishedJobs: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    const result = await api().queue.clearFinished();
    if (!result.ok) {
      get().pushNotice('warning', result.error.message);
      return;
    }
    get().handleQueueSnapshot(result.data.jobs, result.data.paused, result.data.activeCount);
    set((s) => ({ queue: { ...s.queue, selectedJobId: null }, ui: { ...s.ui, logsJobId: null } }));
  },

  clearSucceededJobs: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    const result = await api().queue.clearSucceeded();
    if (!result.ok) {
      get().pushNotice('warning', result.error.message);
      return;
    }
    get().handleQueueSnapshot(result.data.jobs, result.data.paused, result.data.activeCount);
    set((s) => {
      const selectedStillExists =
        s.queue.selectedJobId === null ||
        result.data.jobs.some((job) => job.id === s.queue.selectedJobId);
      return {
        queue: { ...s.queue, selectedJobId: selectedStillExists ? s.queue.selectedJobId : null },
      };
    });
  },

  selectJob: (jobId: string | null) => {
    set((s) => ({ queue: { ...s.queue, selectedJobId: jobId } }));
  },

  repairJob: async (jobId: string) => {
    if (typeof window === 'undefined' || !window.morf) return;
    get().pushNotice('info', '正在向当前 AI Provider 请求命令修复方案…');
    try {
      const result = await api().plan.repair({ jobId });
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return;
      }
      const proposal = result.data.proposal;
      get().pushNotice(
        proposal.fallbackToSoftware ? 'warning' : 'info',
        `修复建议：${proposal.diagnosis || proposal.explanation}`,
      );
    } catch (error) {
      get().pushNotice('error', errText(error));
    }
  },

  handleQueueEvent: (event: QueueEvent) => {
    // Capture whether active queue work existed before this event so a
    // `succeeded` transition can tell "a running batch just finished" apart
    // from an idle queue that merely received new media files.
    const preEventHadActive = get().queue.jobs.some((job) => isActiveQueueState(job.state));
    let completed: { id: string; outputName: string; intermediate: boolean } | null = null;
    set((state) => {
      const logs = state.queue.logs[event.jobId] ?? [];
      const nextLogs = [...logs];
      const pushLog = (channel: JobLogLine['channel'], text: string): void => {
        nextLogs.push({ timestamp: event.timestamp, channel, text });
        if (nextLogs.length > 500) nextLogs.splice(0, nextLogs.length - 500);
      };
      if (event.type === 'log') {
        if (event.lines && event.lines.length > 0) {
          for (const line of event.lines) pushLog('stdout', line);
        } else if (event.message) {
          pushLog('info', event.message);
        }
      } else if (event.type === 'error' && event.message) {
        pushLog('error', event.message);
      } else if (event.type === 'repair' && event.message) {
        pushLog('info', event.message);
      } else if (event.type === 'state' && event.state) {
        pushLog('info', `State → ${event.state}`);
      } else if (event.type === 'verification' && event.verification) {
        pushLog(
          event.verification.valid ? 'info' : 'error',
          `Output verification: ${event.verification.valid ? 'valid' : 'failed'} (${event.verification.outputPath})`,
        );
      }
      const jobs = state.queue.jobs.map((record) => {
        if (record.id !== event.jobId) return record;
        const next: QueueJobRecord = { ...record };
        if (event.type === 'state' && event.state) next.state = event.state;
        if (event.type === 'progress' && event.progress) next.progress = event.progress;
        if (event.type === 'error' && event.message) next.error = event.message;
        if (event.type === 'verification' && event.verification) {
          next.verification = event.verification;
          next.outputPath = event.verification.outputPath;
        }
        return next;
      });
      if (event.type === 'state' && event.state === 'succeeded') {
        const target = jobs.find((record) => record.id === event.jobId);
        if (target) {
          const outputName = target.outputPath
            ? (target.outputPath.replace(/\\/g, '/').split('/').pop() ?? target.outputPath)
            : target.job.outputFileName;
          completed = { id: target.id, outputName, intermediate: target.job.intermediate === true };
        }
      }
      return {
        queue: {
          ...state.queue,
          jobs,
          logs: { ...state.queue.logs, [event.jobId]: nextLogs },
        },
      };
    });
    if (completed) {
      const done = completed as { id: string; outputName: string; intermediate: boolean };
      // Subtle success confirmation with the output filename (final jobs only;
      // intermediate chain segments are temp files and stay quiet).
      if (!done.intermediate) {
        get().pushNotice('success', `任务完成：${done.outputName}`);
      }
      const state = get();
      if (state.settings.config?.autoClearCompleted) {
        const hasActiveJobs = state.queue.jobs.some((job) => isActiveQueueState(job.state));
        // Trigger once a final job or the whole chain has finished cleanly;
        // `clear_succeeded` never removes jobs a pending dependent still needs.
        if (shouldScheduleAutoClear({ enabled: true, intermediate: done.intermediate, hasActiveJobs })) {
          scheduleAutoClear();
        }
      }
    }
    // Auto-clear the media pool only when an active batch just settled with a
    // `succeeded` transition and zero active / failed / canceled jobs remain.
    // `autoClearCompleted` only ever removes succeeded rows, so any failed or
    // canceled job stays visible here and blocks clearing.
    if (event.type === 'state' && event.state === 'succeeded') {
      const state = get();
      const previousWasActive =
        event.previousState !== undefined && isActiveQueueState(event.previousState);
      if (
        shouldAutoClearMediaPoolOnComplete({
          enabled: state.settings.config?.autoClearMediaPoolOnComplete === true,
          justSucceeded: true,
          batchWasActive: preEventHadActive || previousWasActive,
          states: state.queue.jobs.map((job) => job.state),
          mediaPoolLength: state.media.files.length,
        })
      ) {
        state.clearMedia();
        state.pushNotice('success', '全部任务已完成，已自动清空媒体池');
      }
    }
  },

  handleQueueSnapshot: (jobs: QueueJobRecord[], paused: boolean, activeCount: number) => {
    set((state) => {
      // Merge logs for newly finished jobs from stderrTail so the log drawer
      // has content even after an app reload, without discarding live logs.
      const logs = { ...state.queue.logs };
      for (const job of jobs) {
        const existing = logs[job.id];
        if (existing && existing.length > 0) continue;
        const lines: JobLogLine[] = [];
        for (const line of job.stderrTail.slice(-200)) {
          lines.push({ timestamp: new Date().toISOString(), channel: 'stderr', text: line });
        }
        if (lines.length > 0) logs[job.id] = lines;
      }
      const selectedStillExists =
        state.queue.selectedJobId === null || jobs.some((job) => job.id === state.queue.selectedJobId);
      return {
        queue: {
          ...state.queue,
          jobs,
          paused,
          activeCount,
          logs,
          selectedJobId: selectedStillExists ? state.queue.selectedJobId : (jobs[0]?.id ?? null),
        },
      };
    });
  },

  /* ---------------------------------------------------------------------- */
  /* Presets                                                                */
  /* ---------------------------------------------------------------------- */

  loadPresets: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    set((s) => ({ presets: { ...s.presets, loading: true, error: null } }));
    try {
      const [result, builtinResult] = await Promise.all([
        api().presets.list(),
        api().presets.builtinIds(),
      ]);
      if (!result.ok) {
        set((s) => ({ presets: { ...s.presets, loading: false, error: result.error.message } }));
        return;
      }
      const builtinIds = builtinResult.ok ? builtinResult.data.ids : [];
      set((s) => {
        const selectedStillExists =
          s.presets.selectedPresetId !== null &&
          result.data.some((preset) => preset.id === s.presets.selectedPresetId);
        return {
          presets: {
            ...s.presets,
            presets: result.data,
            builtinIds,
            loading: false,
            error: null,
            selectedPresetId: selectedStillExists ? s.presets.selectedPresetId : (result.data[0]?.id ?? null),
          },
        };
      });
    } catch (error) {
      set((s) => ({ presets: { ...s.presets, loading: false, error: errText(error) } }));
    }
  },

  selectPreset: (presetId: string | null) => {
    set((state) => {
      const preset = state.presets.presets.find((entry) => entry.id === presetId);
      const paramValues = preset ? defaultPresetParams(preset) : {};
      return { presets: { ...state.presets, selectedPresetId: presetId, paramValues } };
    });
  },

  setPresetParam: (key: string, value: string | number) => {
    set((state) => ({
      presets: { ...state.presets, paramValues: { ...state.presets.paramValues, [key]: value } },
    }));
  },

  resetPresetParams: (presetId?: string) => {
    set((state) => {
      const targetId = presetId ?? state.presets.selectedPresetId;
      const preset = state.presets.presets.find((entry) => entry.id === targetId);
      const paramValues = preset ? defaultPresetParams(preset) : {};
      return { presets: { ...state.presets, paramValues } };
    });
  },

  savePreset: async (preset: PresetTemplate) => {
    if (typeof window === 'undefined' || !window.morf) return false;
    try {
      const result = await api().presets.save({ preset });
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return false;
      }
      set((s) => ({
        presets: {
          ...s.presets,
          presets: result.data,
          selectedPresetId: preset.id,
          paramValues: Object.fromEntries(preset.parameters.map((parameter) => [parameter.key, parameter.defaultValue])),
          editorMode: null,
          editorDraft: null,
          error: null,
        },
      }));
      get().pushNotice('success', `已保存预设「${preset.name}」。`);
      return true;
    } catch (error) {
      get().pushNotice('error', errText(error));
      return false;
    }
  },

  deletePreset: async (id: string) => {
    if (typeof window === 'undefined' || !window.morf) return false;
    try {
      const result = await api().presets.remove({ id });
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return false;
      }
      set((s) => ({
        presets: {
          ...s.presets,
          presets: result.data,
          selectedPresetId: s.presets.selectedPresetId === id ? (result.data[0]?.id ?? null) : s.presets.selectedPresetId,
          editorMode: s.presets.editorDraft?.id === id ? null : s.presets.editorMode,
          editorDraft: s.presets.editorDraft?.id === id ? null : s.presets.editorDraft,
        },
      }));
      get().pushNotice('info', '已删除自定义预设。');
      return true;
    } catch (error) {
      get().pushNotice('error', errText(error));
      return false;
    }
  },

  exportPresets: async (ids?: string[]) => {
    if (typeof window === 'undefined' || !window.morf) return null;
    try {
      const result = await api().presets.export(ids ? { ids } : {});
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return null;
      }
      return result.data.json;
    } catch (error) {
      get().pushNotice('error', errText(error));
      return null;
    }
  },

  importPresets: async (json: string) => {
    if (typeof window === 'undefined' || !window.morf) return false;
    try {
      const result = await api().presets.import({ json });
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return false;
      }
      set((s) => ({ presets: { ...s.presets, presets: result.data.presets } }));
      get().pushNotice('success', `已导入 ${result.data.importedCount} 个预设。`);
      return true;
    } catch (error) {
      get().pushNotice('error', errText(error));
      return false;
    }
  },

  exportPresetsToFile: async (ids?: string[]) => {
    if (typeof window === 'undefined' || !window.morf) return null;
    try {
      const result = await api().presets.exportFile(ids ? { ids } : {});
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return null;
      }
      if (!result.data.savedPath) {
        get().pushNotice('info', '已取消导出预设文件。');
        return null;
      }
      get().pushNotice('success', `预设已导出到 ${result.data.savedPath}`);
      return result.data.savedPath;
    } catch (error) {
      get().pushNotice('error', errText(error));
      return null;
    }
  },

  importPresetsFromFile: async () => {
    if (typeof window === 'undefined' || !window.morf) return false;
    try {
      const result = await api().presets.importFile();
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return false;
      }
      if (result.data.canceled) return false;
      set((s) => ({ presets: { ...s.presets, presets: result.data.presets, error: null } }));
      get().pushNotice('success', `已从文件导入 ${result.data.importedCount} 个预设。`);
      return true;
    } catch (error) {
      get().pushNotice('error', errText(error));
      return false;
    }
  },

  renderSelectedPreset: async () => {
    const state = get();
    const presetId = state.presets.selectedPresetId;
    if (!presetId) return;
    if (typeof window === 'undefined' || !window.morf) return;
    const preset = state.presets.presets.find((entry) => entry.id === presetId);
    if (preset && preset.kind === 'prompt') {
      // Prompt presets become natural-language instructions for the AI planner.
      get().promptSelectedPreset();
      return;
    }
    const inputPaths = state.media.files.map((file) => file.path);
    if (inputPaths.length === 0) {
      get().pushNotice('warning', '请先向媒体池添加媒体文件，再应用预设。');
      return;
    }
    set((s) => ({ prompt: { ...s.prompt, isPlanning: true, planError: null } }));
    try {
      // Duration-dependent presets (flagged via the preset UI registry) receive
      // the probed duration per input file, in the same order as `inputPaths`.
      const durationsSec = preset && presetNeedsDurations(preset)
        ? state.media.files.map((file) =>
            file.durationSec !== null && Number.isFinite(file.durationSec) && file.durationSec > 0
              ? file.durationSec
              : null,
          )
        : undefined;
      const result = await api().presets.render({
        presetId,
        inputPaths,
        paramValues: state.presets.paramValues,
        ...(durationsSec !== undefined ? { durationsSec } : {}),
        ...(state.prompt.conflictPolicy !== null ? { conflictPolicy: state.prompt.conflictPolicy } : {}),
      });
      if (!result.ok) {
        set((s) => ({ prompt: { ...s.prompt, isPlanning: false, planError: result.error.message } }));
        get().pushNotice('error', result.error.message);
        return;
      }
      set((s) => ({
        prompt: { ...s.prompt, isPlanning: false, activePlan: result.data, planError: null },
        ui: { ...s.ui, presetsOpen: false },
      }));
    } catch (error) {
      set((s) => ({ prompt: { ...s.prompt, isPlanning: false, planError: errText(error) } }));
    }
  },

  promptSelectedPreset: () => {
    const state = get();
    const presetId = state.presets.selectedPresetId;
    if (!presetId) return;
    const preset = state.presets.presets.find((entry) => entry.id === presetId);
    if (!preset) return;
    const rendered = formatPresetPrompt(preset, state.presets.paramValues);
    if (!rendered) {
      get().pushNotice('warning', '该预设没有可填入的自然语言指令模板。');
      return;
    }
    get().setUserPrompt(rendered);
    set((s) => ({
      ui: { ...s.ui, presetsOpen: false, promptFocusRequest: s.ui.promptFocusRequest + 1 },
    }));
  },

  openPresetEditor: (mode: 'create' | 'edit', draft?: PresetTemplate | null) => {
    set((s) => ({
      presets: {
        ...s.presets,
        editorMode: mode,
        editorDraft: draft ?? null,
      },
      ui: {
        ...s.ui,
        presetsOpen: true,
        settingsOpen: false,
      },
    }));
  },

  closePresetEditor: () => {
    set((s) => ({ presets: { ...s.presets, editorMode: null, editorDraft: null } }));
  },

  requestPromptFocus: () => {
    set((s) => ({ ui: { ...s.ui, promptFocusRequest: s.ui.promptFocusRequest + 1 } }));
  },

  /* ---------------------------------------------------------------------- */
  /* Settings                                                               */
  /* ---------------------------------------------------------------------- */

  loadSettings: async () => {
    if (typeof window === 'undefined' || !window.morf) return;
    try {
      const result = await api().settings.get();
      if (!result.ok) {
        set((s) => ({ settings: { ...s.settings, error: result.error.message, loaded: true } }));
        return;
      }
      const view: SettingsView = result.data;
      const config = withConfigDefaults(view.config);
      set((s) => ({
        settings: {
          ...s.settings,
          loaded: true,
          config,
          apiKeys: view.apiKeys,
          safeStorageAvailable: view.safeStorageAvailable,
          error: null,
        },
        ui: { ...s.ui, theme: config.theme },
      }));
      if (get().settings.loaded) get().applyTheme();
    } catch (error) {
      set((s) => ({ settings: { ...s.settings, loaded: true, error: errText(error) } }));
    }
  },

  updateSettings: async (patch: Partial<AppConfig>) => {
    if (typeof window === 'undefined' || !window.morf) return;
    set((s) => ({ settings: { ...s.settings, saving: true, error: null } }));
    try {
      const result = await api().settings.update(patch);
      if (!result.ok) {
        set((s) => ({ settings: { ...s.settings, saving: false, error: result.error.message } }));
        get().pushNotice('error', result.error.message);
        return;
      }
      const view = result.data;
      const config = withConfigDefaults(view.config);
      set((s) => ({
        settings: {
          ...s.settings,
          saving: false,
          loaded: true,
          config,
          apiKeys: view.apiKeys,
          safeStorageAvailable: view.safeStorageAvailable,
          error: null,
        },
        ui: { ...s.ui, theme: config.theme },
      }));
      get().applyTheme();
    } catch (error) {
      set((s) => ({ settings: { ...s.settings, saving: false, error: errText(error) } }));
    }
  },

  setApiKey: async (providerId: string, apiKey: string) => {
    if (typeof window === 'undefined' || !window.morf) return false;
    try {
      const result = await api().settings.setApiKey({ providerId, apiKey });
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return false;
      }
      set((s) => ({
        settings: {
          ...s.settings,
          apiKeys: { ...s.settings.apiKeys, [providerId]: result.data.masked },
        },
      }));
      get().pushNotice('success', 'API Key 已加密保存。');
      return true;
    } catch (error) {
      get().pushNotice('error', errText(error));
      return false;
    }
  },

  deleteApiKey: async (providerId: string) => {
    if (typeof window === 'undefined' || !window.morf) return false;
    try {
      const result = await api().settings.deleteApiKey({ providerId });
      if (!result.ok) {
        get().pushNotice('error', result.error.message);
        return false;
      }
      if (result.data.removed) {
        set((s) => {
          const next = { ...s.settings.apiKeys };
          delete next[providerId];
          return { settings: { ...s.settings, apiKeys: next } };
        });
        get().pushNotice('info', '已删除存储的 API Key。');
      }
      return result.data.removed;
    } catch (error) {
      get().pushNotice('error', errText(error));
      return false;
    }
  },

  testProvider: async (providerId: string) => {
    if (typeof window === 'undefined' || !window.morf) return;
    set((s) => ({ settings: { ...s.settings, testingProviderId: providerId } }));
    try {
      const result = await api().settings.testProvider({ providerId });
      if (!result.ok) {
        set((s) => ({ settings: { ...s.settings, testingProviderId: null } }));
        get().pushNotice('error', result.error.message);
        return;
      }
      set((s) => ({
        settings: {
          ...s.settings,
          testingProviderId: null,
          providerTest: {
            providerId,
            reachable: result.data.reachable,
            latencyMs: result.data.latencyMs,
            message: result.data.message,
            testedAt: new Date().toISOString(),
          },
        },
      }));
    } catch (error) {
      set((s) => ({ settings: { ...s.settings, testingProviderId: null } }));
      get().pushNotice('error', errText(error));
    }
  },

  loadOllamaModels: async (baseUrl?: string) => {
    if (typeof window === 'undefined' || !window.morf) return;
    set((s) => ({ settings: { ...s.settings, ollamaModelsLoading: true, ollamaError: null } }));
    try {
      const result = await api().settings.listOllamaModels(baseUrl ? { baseUrl } : {});
      if (!result.ok) {
        set((s) => ({
          settings: { ...s.settings, ollamaModelsLoading: false, ollamaError: result.error.message, ollamaModels: [] },
        }));
        return;
      }
      set((s) => ({
        settings: {
          ...s.settings,
          ollamaModelsLoading: false,
          ollamaModels: result.data.models,
          ollamaError: null,
        },
      }));
    } catch (error) {
      set((s) => ({
        settings: { ...s.settings, ollamaModelsLoading: false, ollamaError: errText(error) },
      }));
    }
  },

  /* ---------------------------------------------------------------------- */
  /* UI drawers / theme / notices                                           */
  /* ---------------------------------------------------------------------- */

  setPresetsOpen: (open: boolean) => {
    set((s) => ({ ui: { ...s.ui, presetsOpen: open, settingsOpen: open ? false : s.ui.settingsOpen } }));
  },

  setSettingsOpen: (open: boolean) => {
    set((s) => ({ ui: { ...s.ui, settingsOpen: open, presetsOpen: open ? false : s.ui.presetsOpen } }));
  },

  openLogs: (jobId: string) => {
    set((s) => ({ ui: { ...s.ui, logsJobId: jobId } }));
  },

  closeLogs: () => {
    set((s) => ({ ui: { ...s.ui, logsJobId: null } }));
  },

  setTheme: (theme: ThemeMode) => {
    set((s) => ({ ui: { ...s.ui, theme } }));
    applyThemeToDocument(theme);
    if (get().settings.config && typeof window !== 'undefined' && window.morf) {
      void get().updateSettings({ theme });
    }
  },

  applyTheme: () => {
    applyThemeToDocument(get().ui.theme);
  },

  pushNotice: (tone: NoticeTone, message: string) => {
    noticeSequence += 1;
    const notice: Notice = { id: noticeSequence, tone, message };
    set((s) => ({ notices: [...s.notices.slice(-4), notice] }));
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        get().dismissNotice(notice.id);
      }, 6000);
    }
  },

  dismissNotice: (id: number) => {
    set((s) => ({ notices: s.notices.filter((notice) => notice.id !== id) }));
  },
}));
