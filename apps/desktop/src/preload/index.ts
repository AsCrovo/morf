import { contextBridge, ipcRenderer, webUtils } from 'electron';

import { IPC_CHANNELS } from '../shared/channels';
import type {
  AppConfigPatch,
  EnvDetectInput,
  EnvDownloadFfmpegInput,
  EnvDownloadProgressPush,
  IpcResult,
  MediaExpandPathsInput,
  MediaProbeInput,
  MorfApi,
  PlanGenerateInput,
  PlanRepairInput,
  PresetDeleteInput,
  PresetExportInput,
  PresetImportInput,
  PresetRenderInput,
  PresetSaveInput,
  QueueCancelInput,
  QueueEnqueueInput,
  QueueRetryInput,
  SettingsDeleteApiKeyInput,
  SettingsListOllamaModelsInput,
  SettingsSetApiKeyInput,
  SettingsTestProviderInput,
  ShellOpenPathInput,
  ShellShowInFolderInput,
} from '../shared/channels';
import type { QueueEvent, QueueSnapshot } from '../shared/channels';

function invoke<T>(channel: string, payload?: unknown): Promise<IpcResult<T>> {
  return ipcRenderer.invoke(channel, payload) as Promise<IpcResult<T>>;
}

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: T): void => {
    listener(payload);
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const api: MorfApi = {
  env: {
    detect: (input?: EnvDetectInput) => invoke(IPC_CHANNELS.envDetect, input ?? {}),
    downloadFfmpeg: (input?: EnvDownloadFfmpegInput) =>
      invoke(IPC_CHANNELS.envDownloadFfmpeg, input ?? {}),
    cancelDownload: () => invoke(IPC_CHANNELS.envCancelDownload),
    onDownloadProgress: (listener: (event: EnvDownloadProgressPush) => void) =>
      subscribe<EnvDownloadProgressPush>(IPC_CHANNELS.envDownloadProgress, listener),
  },
  media: {
    expandPaths: (input: MediaExpandPathsInput) => invoke(IPC_CHANNELS.mediaExpandPaths, input),
    probe: (input: MediaProbeInput) => invoke(IPC_CHANNELS.mediaProbe, input),
  },
  plan: {
    generate: (input: PlanGenerateInput) => invoke(IPC_CHANNELS.planGenerate, input),
    repair: (input: PlanRepairInput) => invoke(IPC_CHANNELS.planRepair, input),
  },
  queue: {
    enqueue: (input: QueueEnqueueInput) => invoke(IPC_CHANNELS.queueEnqueue, input),
    cancel: (input?: QueueCancelInput) => invoke(IPC_CHANNELS.queueCancel, input ?? {}),
    retry: (input: QueueRetryInput) => invoke(IPC_CHANNELS.queueRetry, input),
    pause: () => invoke(IPC_CHANNELS.queuePause),
    resume: () => invoke(IPC_CHANNELS.queueResume),
    clearFinished: () => invoke(IPC_CHANNELS.queueClearFinished),
    snapshot: () => invoke(IPC_CHANNELS.queueSnapshot),
    onEvent: (listener: (event: QueueEvent) => void) =>
      subscribe<QueueEvent>(IPC_CHANNELS.queueEvent, listener),
    onSnapshot: (listener: (snapshot: QueueSnapshot) => void) =>
      subscribe<QueueSnapshot>(IPC_CHANNELS.queueSnapshotEvent, listener),
  },
  presets: {
    list: () => invoke(IPC_CHANNELS.presetList),
    builtinIds: () => invoke(IPC_CHANNELS.presetBuiltinIds),
    save: (input: PresetSaveInput) => invoke(IPC_CHANNELS.presetSave, input),
    remove: (input: PresetDeleteInput) => invoke(IPC_CHANNELS.presetDelete, input),
    export: (input?: PresetExportInput) => invoke(IPC_CHANNELS.presetExport, input ?? {}),
    import: (input: PresetImportInput) => invoke(IPC_CHANNELS.presetImport, input),
    exportFile: (input?: PresetExportInput) => invoke(IPC_CHANNELS.presetExportFile, input ?? {}),
    importFile: () => invoke(IPC_CHANNELS.presetImportFile),
    render: (input: PresetRenderInput) => invoke(IPC_CHANNELS.presetRender, input),
  },
  settings: {
    get: () => invoke(IPC_CHANNELS.settingsGet),
    update: (patch: AppConfigPatch) => invoke(IPC_CHANNELS.settingsUpdate, patch),
    setApiKey: (input: SettingsSetApiKeyInput) => invoke(IPC_CHANNELS.settingsSetApiKey, input),
    deleteApiKey: (input: SettingsDeleteApiKeyInput) =>
      invoke(IPC_CHANNELS.settingsDeleteApiKey, input),
    testProvider: (input: SettingsTestProviderInput) =>
      invoke(IPC_CHANNELS.settingsTestProvider, input),
    listOllamaModels: (input?: SettingsListOllamaModelsInput) =>
      invoke(IPC_CHANNELS.settingsListOllamaModels, input ?? {}),
  },
  shell: {
    pickFiles: () => invoke(IPC_CHANNELS.shellPickFiles),
    pickFolder: () => invoke(IPC_CHANNELS.shellPickFolder),
    openPath: (input: ShellOpenPathInput) => invoke(IPC_CHANNELS.shellOpenPath, input),
    showInFolder: (input: ShellShowInFolderInput) =>
      invoke(IPC_CHANNELS.shellShowInFolder, input),
  },
  window: {
    minimize: () => invoke(IPC_CHANNELS.windowMinimize),
    maximizeToggle: () => invoke(IPC_CHANNELS.windowMaximizeToggle),
    close: () => invoke(IPC_CHANNELS.windowClose),
    isMaximized: () => invoke(IPC_CHANNELS.windowIsMaximized),
  },
  getPathsForDroppedFiles: (files: File[]): string[] => {
    const paths: string[] = [];
    for (const file of files) {
      try {
        const resolved = webUtils.getPathForFile(file);
        if (resolved && resolved.length > 0) paths.push(resolved);
      } catch {
        // File may not map to a local path (e.g. clipboard image).
      }
    }
    return paths;
  },
};

contextBridge.exposeInMainWorld('morf', api);
