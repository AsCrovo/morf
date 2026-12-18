import { BrowserWindow, dialog, ipcMain, shell } from 'electron';
import type { IpcMainInvokeEvent, OpenDialogOptions } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';

import type { PresetTemplate } from '@morf/core';

import {
  AppConfigPatchSchema,
  EnvDetectInputSchema,
  EnvDownloadFfmpegInputSchema,
  IPC_CHANNELS,
  MediaExpandPathsInputSchema,
  MediaProbeInputSchema,
  PlanGenerateInputSchema,
  PlanRepairInputSchema,
  PresetDeleteInputSchema,
  PresetExportFileInputSchema,
  PresetExportInputSchema,
  PresetImportInputSchema,
  PresetRenderInputSchema,
  PresetSaveInputSchema,
  QueueCancelInputSchema,
  QueueEnqueueInputSchema,
  QueueRetryInputSchema,
  SettingsDeleteApiKeyInputSchema,
  SettingsListOllamaModelsInputSchema,
  SettingsSetApiKeyInputSchema,
  SettingsTestProviderInputSchema,
  ShellOpenPathInputSchema,
  ShellShowInFolderInputSchema,
  ipcErr,
  ipcOk,
  safeParseIpcInput,
} from '../shared/ipc';
import type {
  EnvDownloadFfmpegResult,
  IpcResult,
  PresetExportFileResult,
  PresetImportFileResult,
  SettingsView,
} from '../shared/channels';
import type { ConfigStore } from './config-store';
import type { PresetStore } from './preset-store';
import type { SecretStore } from './secret-store';
import type { QueueService } from './queue-service';

export interface IpcHandlerDeps {
  configStore: ConfigStore;
  secretStore: SecretStore;
  presetStore: PresetStore;
  queueService: QueueService;
  /** Resolve the focused (or main) BrowserWindow for dialog parenting. */
  getWindow: () => BrowserWindow | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function settingsView(configStore: ConfigStore, secretStore: SecretStore): SettingsView {
  return {
    config: configStore.get(),
    // Masked preview strings only — decrypted keys never leave the main process.
    apiKeys: secretStore.listMaskedKeys(),
    safeStorageAvailable: secretStore.isAvailable(),
  };
}

/**
 * Register every `ipcMain.handle` channel with Zod payload validation and a
 * structured `IpcResult` envelope. Registrations are returned as a disposer
 * for clean teardown (tests / hot reload).
 */
export function registerIpcHandlers(deps: IpcHandlerDeps): () => void {
  const { configStore, secretStore, presetStore, queueService, getWindow } = deps;
  const channels: string[] = [];

  const handle = <T>(channel: string, handler: (event: IpcMainInvokeEvent, raw: unknown) => Promise<IpcResult<T>> | IpcResult<T>): void => {
    channels.push(channel);
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, raw: unknown) => {
      try {
        return await handler(event, raw);
      } catch (error) {
        return ipcErr('INTERNAL_ERROR', errorMessage(error));
      }
    });
  };

  /* ---------------------------------------------------------------------- */
  /* Environment                                                            */
  /* ---------------------------------------------------------------------- */

  handle(IPC_CHANNELS.envDetect, async (_event, raw) => {
    const parsed = safeParseIpcInput(EnvDetectInputSchema, raw, 'env:detect');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    const result = await queueService.detectEnvironment(parsed.data.forceRefresh ?? false);
    return ipcOk(result);
  });

  handle(IPC_CHANNELS.envDownloadFfmpeg, async (_event, raw) => {
    const parsed = safeParseIpcInput(EnvDownloadFfmpegInputSchema, raw, 'env:downloadFfmpeg');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.downloadFfmpeg({
      url: parsed.data.url,
      expectedSha256: parsed.data.expectedSha256,
    });
  });

  handle(IPC_CHANNELS.envCancelDownload, () => queueService.cancelDownload());

  /* ---------------------------------------------------------------------- */
  /* Media                                                                  */
  /* ---------------------------------------------------------------------- */

  handle(IPC_CHANNELS.mediaExpandPaths, async (_event, raw) => {
    const parsed = safeParseIpcInput(MediaExpandPathsInputSchema, raw, 'media:expandPaths');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.expandPaths(parsed.data.paths);
  });

  handle(IPC_CHANNELS.mediaProbe, async (_event, raw) => {
    const parsed = safeParseIpcInput(MediaProbeInputSchema, raw, 'media:probe');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.probePaths(parsed.data.paths);
  });

  /* ---------------------------------------------------------------------- */
  /* Planner & repair                                                       */
  /* ---------------------------------------------------------------------- */

  handle(IPC_CHANNELS.planGenerate, async (_event, raw) => {
    const parsed = safeParseIpcInput(PlanGenerateInputSchema, raw, 'plan:generate');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.generatePlan(parsed.data);
  });

  handle(IPC_CHANNELS.planRepair, async (_event, raw) => {
    const parsed = safeParseIpcInput(PlanRepairInputSchema, raw, 'plan:repair');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.repair(parsed.data.jobId);
  });

  /* ---------------------------------------------------------------------- */
  /* Queue                                                                  */
  /* ---------------------------------------------------------------------- */

  handle(IPC_CHANNELS.queueEnqueue, async (_event, raw) => {
    const parsed = safeParseIpcInput(QueueEnqueueInputSchema, raw, 'queue:enqueue');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.enqueue(parsed.data);
  });

  handle(IPC_CHANNELS.queueCancel, async (_event, raw) => {
    const parsed = safeParseIpcInput(QueueCancelInputSchema, raw, 'queue:cancel');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.cancel(parsed.data.jobId);
  });

  handle(IPC_CHANNELS.queueRetry, async (_event, raw) => {
    const parsed = safeParseIpcInput(QueueRetryInputSchema, raw, 'queue:retry');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.retry(parsed.data.jobId);
  });

  handle(IPC_CHANNELS.queuePause, () => queueService.pause());
  handle(IPC_CHANNELS.queueResume, () => queueService.resume());
  handle(IPC_CHANNELS.queueClearFinished, () => queueService.clearFinished());
  handle(IPC_CHANNELS.queueSnapshot, () => queueService.snapshot());

  /* ---------------------------------------------------------------------- */
  /* Presets                                                                */
  /* ---------------------------------------------------------------------- */

  handle(IPC_CHANNELS.presetList, () => ipcOk<PresetTemplate[]>(presetStore.list()));

  handle(IPC_CHANNELS.presetBuiltinIds, () =>
    ipcOk({ ids: presetStore.getBuiltins().map((preset) => preset.id) }),
  );

  handle(IPC_CHANNELS.presetSave, (_event, raw) => {
    const parsed = safeParseIpcInput(PresetSaveInputSchema, raw, 'preset:save');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    const result = presetStore.save(parsed.data.preset);
    if (!result.ok) return ipcErr(result.code, result.message);
    return ipcOk(result.presets);
  });

  handle(IPC_CHANNELS.presetDelete, (_event, raw) => {
    const parsed = safeParseIpcInput(PresetDeleteInputSchema, raw, 'preset:delete');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    const result = presetStore.remove(parsed.data.id);
    if (!result.ok) return ipcErr(result.code, result.message);
    return ipcOk(result.presets);
  });

  handle(IPC_CHANNELS.presetExport, (_event, raw) => {
    const parsed = safeParseIpcInput(PresetExportInputSchema, raw, 'preset:export');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    try {
      return ipcOk({ json: presetStore.exportJson(parsed.data.ids) });
    } catch (error) {
      return ipcErr('PRESET_EXPORT_FAILED', errorMessage(error));
    }
  });

  handle(IPC_CHANNELS.presetImport, (_event, raw) => {
    const parsed = safeParseIpcInput(PresetImportInputSchema, raw, 'preset:import');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    try {
      const result = presetStore.importJson(parsed.data.json);
      return ipcOk(result);
    } catch (error) {
      return ipcErr('PRESET_IMPORT_FAILED', errorMessage(error));
    }
  });

  handle(IPC_CHANNELS.presetExportFile, async (_event, raw): Promise<IpcResult<PresetExportFileResult>> => {
    const parsed = safeParseIpcInput(PresetExportFileInputSchema, raw, 'preset:exportFile');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    try {
      const json = presetStore.exportJson(parsed.data.ids);
      const window = getWindow();
      const options = {
        title: '导出预设 JSON',
        defaultPath: 'morf-presets.json',
        filters: [{ name: 'Morf 预设文件', extensions: ['json'] }],
      };
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) {
        return ipcOk({ savedPath: null });
      }
      await writeFile(result.filePath, `${json}\n`, 'utf8');
      return ipcOk({ savedPath: result.filePath });
    } catch (error) {
      return ipcErr('PRESET_EXPORT_FAILED', errorMessage(error));
    }
  });

  handle(IPC_CHANNELS.presetImportFile, async (): Promise<IpcResult<PresetImportFileResult>> => {
    try {
      const window = getWindow();
      const options: OpenDialogOptions = {
        title: '导入预设 JSON',
        properties: ['openFile'],
        filters: [{ name: 'Morf 预设文件', extensions: ['json'] }],
      };
      const result = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options);
      const selectedPath = result.canceled ? undefined : result.filePaths[0];
      if (!selectedPath) {
        return ipcOk({ importedCount: 0, presets: presetStore.list(), canceled: true });
      }
      let raw: string;
      try {
        raw = await readFile(selectedPath, 'utf8');
      } catch (error) {
        return ipcErr('PRESET_IMPORT_FAILED', `无法读取预设文件：${errorMessage(error)}`);
      }
      const imported = presetStore.importJson(raw);
      return ipcOk(imported);
    } catch (error) {
      return ipcErr('PRESET_IMPORT_FAILED', errorMessage(error));
    }
  });

  handle(IPC_CHANNELS.presetRender, async (_event, raw) => {
    const parsed = safeParseIpcInput(PresetRenderInputSchema, raw, 'preset:render');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.renderPresetPlan(parsed.data);
  });

  /* ---------------------------------------------------------------------- */
  /* Settings & secrets                                                     */
  /* ---------------------------------------------------------------------- */

  handle(IPC_CHANNELS.settingsGet, () => ipcOk(settingsView(configStore, secretStore)));

  handle(IPC_CHANNELS.settingsUpdate, (_event, raw) => {
    const parsed = safeParseIpcInput(AppConfigPatchSchema, raw, 'settings:update');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    try {
      const before = configStore.get();
      const updated = configStore.update(parsed.data);
      if (before.ffmpegPath !== updated.ffmpegPath || before.ffprobePath !== updated.ffprobePath) {
        queueService.invalidateEnvironment();
      }
      return ipcOk(settingsView(configStore, secretStore));
    } catch (error) {
      return ipcErr('SETTINGS_UPDATE_FAILED', errorMessage(error));
    }
  });

  handle(IPC_CHANNELS.settingsSetApiKey, (_event, raw) => {
    const parsed = safeParseIpcInput(SettingsSetApiKeyInputSchema, raw, 'settings:setApiKey');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    const result = secretStore.setApiKey(parsed.data.providerId, parsed.data.apiKey);
    if (!result.ok) return ipcErr(result.code, result.message);
    return ipcOk({ masked: result.masked });
  });

  handle(IPC_CHANNELS.settingsDeleteApiKey, (_event, raw) => {
    const parsed = safeParseIpcInput(SettingsDeleteApiKeyInputSchema, raw, 'settings:deleteApiKey');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    const result = secretStore.deleteApiKey(parsed.data.providerId);
    return ipcOk({ removed: result.removed });
  });

  handle(IPC_CHANNELS.settingsTestProvider, async (_event, raw) => {
    const parsed = safeParseIpcInput(SettingsTestProviderInputSchema, raw, 'settings:testProvider');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.testProvider(parsed.data.providerId);
  });

  handle(IPC_CHANNELS.settingsListOllamaModels, async (_event, raw) => {
    const parsed = safeParseIpcInput(SettingsListOllamaModelsInputSchema, raw, 'settings:listOllamaModels');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    return queueService.listOllamaModels(parsed.data.baseUrl);
  });

  /* ---------------------------------------------------------------------- */
  /* Shell & window                                                         */
  /* ---------------------------------------------------------------------- */

  handle(IPC_CHANNELS.shellPickFiles, async () => {
    const window = getWindow();
    const options: OpenDialogOptions = {
      title: 'Select media files',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Media files',
          extensions: [
            'mp4',
            'mkv',
            'mov',
            'avi',
            'webm',
            'flv',
            'ts',
            'm4v',
            'mp3',
            'wav',
            'flac',
            'aac',
            'm4a',
            'ogg',
            'opus',
            'png',
            'jpg',
            'jpeg',
            'webp',
            'avif',
            'gif',
            'bmp',
            'tiff',
          ],
        },
        { name: 'All files', extensions: ['*'] },
      ],
    };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return ipcOk({ paths: result.canceled ? [] : result.filePaths });
  });

  handle(IPC_CHANNELS.shellPickFolder, async () => {
    const window = getWindow();
    const options: OpenDialogOptions = {
      title: 'Select a folder',
      properties: ['openDirectory'],
    };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    const first = result.canceled ? undefined : result.filePaths[0];
    return ipcOk({ path: first ?? null });
  });

  handle(IPC_CHANNELS.shellOpenPath, async (_event, raw) => {
    const parsed = safeParseIpcInput(ShellOpenPathInputSchema, raw, 'shell:openPath');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    const error = await shell.openPath(parsed.data.path);
    return ipcOk({ error });
  });

  handle(IPC_CHANNELS.shellShowInFolder, async (_event, raw) => {
    const parsed = safeParseIpcInput(ShellShowInFolderInputSchema, raw, 'shell:showInFolder');
    if (!parsed.ok) return ipcErr(parsed.code, parsed.message);
    shell.showItemInFolder(parsed.data.path);
    return ipcOk({ ok: true });
  });

  handle(IPC_CHANNELS.windowMinimize, () => {
    getWindow()?.minimize();
    return ipcOk(null);
  });

  handle(IPC_CHANNELS.windowMaximizeToggle, () => {
    const window = getWindow();
    if (!window) return ipcOk({ maximized: false });
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
    return ipcOk({ maximized: window.isMaximized() });
  });

  handle(IPC_CHANNELS.windowClose, () => {
    getWindow()?.close();
    return ipcOk(null);
  });

  handle(IPC_CHANNELS.windowIsMaximized, () => ipcOk({ maximized: getWindow()?.isMaximized() ?? false }));

  return () => {
    for (const channel of channels) {
      ipcMain.removeHandler(channel);
    }
  };
}
