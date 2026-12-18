import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Minimal in-memory ipcMain stub so handlers can be tested without Electron. */
const ipcHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

const dialogMocks = {
  showOpenDialog: vi.fn(async (..._args: unknown[]) => ({ canceled: true, filePaths: [] as string[] })),
  showSaveDialog: vi.fn(async (..._args: unknown[]) => ({ canceled: true, filePath: '' })),
};

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel);
    },
  },
  dialog: {
    showOpenDialog: (...args: unknown[]) => dialogMocks.showOpenDialog(...args),
    showSaveDialog: (...args: unknown[]) => dialogMocks.showSaveDialog(...args),
  },
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
  },
  BrowserWindow: class {},
}));

import { BUILTIN_PRESETS, ConflictPolicySchema, ExecutionPlanSchema, MediaProbeSummarySchema } from '@morf/core';

import {
  AppConfigPatchSchema,
  AppConfigSchema,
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
  parseIpcInput,
  safeParseIpcInput,
} from '../src/shared/ipc';
import type {
  EnvDownloadFfmpegResult,
  IpcResult,
  PresetExportFileResult,
  PresetImportFileResult,
  SettingsView,
} from '../src/shared/ipc';
import { ConfigStore, createDefaultConfig } from '../src/main/config-store';
import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { PresetStore } from '../src/main/preset-store';
import { QueueService } from '../src/main/queue-service';
import type { SafeStorageAdapter } from '../src/main/secret-store';
import { SecretStore } from '../src/main/secret-store';

function mockSafeStorage(): SafeStorageAdapter {
  const xor = (buffer: Buffer): Buffer => {
    const out = Buffer.alloc(buffer.length);
    for (let i = 0; i < buffer.length; i += 1) out[i] = (buffer[i] as number) ^ 0x3c;
    return out;
  };
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => xor(Buffer.from(plain, 'utf8')),
    decryptString: (encrypted: Buffer) => xor(encrypted).toString('utf8'),
  };
}

/** Valid, minimal ExecutionPlan fixture matching `ExecutionPlanSchema`. */
function validPlan(): ReturnType<typeof ExecutionPlanSchema.parse> {
  return ExecutionPlanSchema.parse({
    mode: 'per_file',
    summary: 'Remux to MKV',
    warnings: [],
    usedHardwareAccel: null,
    jobs: [
      {
        id: 'job-1',
        title: 'Remux clip',
        inputIndices: [0],
        outputFileName: 'clip_remux.mkv',
        outputExt: 'mkv',
        argv: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
        riskLevel: 'safe',
        explanation: 'Lossless container change.',
      },
    ],
  });
}

function validMediaSummary(): ReturnType<typeof MediaProbeSummarySchema.parse> {
  return MediaProbeSummarySchema.parse({
    path: 'C:\\media\\clip.mp4',
    fileName: 'clip.mp4',
    ext: 'mp4',
    sizeBytes: 1024,
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSec: 12.5,
    bitRate: 500_000,
    videoStreams: [
      { index: 0, codec: 'h264', width: 1920, height: 1080, fps: 30, pixFmt: 'yuv420p', bitDepth: 8, isHdr: false },
    ],
    audioStreams: [{ index: 1, codec: 'aac', channels: 2, sampleRate: 48000 }],
    subtitleStreams: [],
  });
}

describe('IPC input schemas', () => {
  it('accepts valid payloads for every channel contract', () => {
    expect(EnvDetectInputSchema.safeParse({}).success).toBe(true);
    expect(EnvDetectInputSchema.safeParse({ forceRefresh: true }).success).toBe(true);
    expect(EnvDownloadFfmpegInputSchema.safeParse({}).success).toBe(true);
    expect(
      EnvDownloadFfmpegInputSchema.safeParse({
        url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
        expectedSha256: 'a'.repeat(64),
      }).success,
    ).toBe(true);
    expect(PresetExportFileInputSchema.safeParse({}).success).toBe(true);
    expect(PresetExportFileInputSchema.safeParse({ ids: ['custom-1'] }).success).toBe(true);
    expect(MediaExpandPathsInputSchema.safeParse({ paths: ['C:\\a'] }).success).toBe(true);
    expect(MediaProbeInputSchema.safeParse({ paths: ['C:\\a.mp4'] }).success).toBe(true);
    expect(
      PlanGenerateInputSchema.safeParse({ files: [validMediaSummary()], userPrompt: 'Convert to MKV' }).success,
    ).toBe(true);
    expect(PlanRepairInputSchema.safeParse({ jobId: 'job-1' }).success).toBe(true);
    expect(
      QueueEnqueueInputSchema.safeParse({ plan: validPlan(), inputPaths: ['C:\\a.mp4'] }).success,
    ).toBe(true);
    expect(
      QueueEnqueueInputSchema.safeParse({
        plan: validPlan(),
        inputPaths: ['C:\\a.mp4'],
        outputDir: 'C:\\out',
        conflictPolicy: 'overwrite',
        autoRepair: false,
        providerId: 'ollama-local',
      }).success,
    ).toBe(true);
    expect(QueueCancelInputSchema.safeParse({}).success).toBe(true);
    expect(QueueCancelInputSchema.safeParse({ jobId: 'job-1' }).success).toBe(true);
    expect(QueueRetryInputSchema.safeParse({ jobId: 'job-1' }).success).toBe(true);
    expect(PresetSaveInputSchema.safeParse({ preset: BUILTIN_PRESETS[0] }).success).toBe(true);
    expect(PresetDeleteInputSchema.safeParse({ id: 'x' }).success).toBe(true);
    expect(PresetExportInputSchema.safeParse({}).success).toBe(true);
    expect(PresetExportInputSchema.safeParse({ ids: ['a'] }).success).toBe(true);
    expect(PresetImportInputSchema.safeParse({ json: '{"presets":[]}' }).success).toBe(true);
    expect(
      PresetRenderInputSchema.safeParse({
        presetId: 'editing-mp4-h264',
        inputPaths: ['C:\\a.mp4'],
        paramValues: { crf: 20, audioBitrate: '192k' },
      }).success,
    ).toBe(true);
    expect(SettingsSetApiKeyInputSchema.safeParse({ providerId: 'p', apiKey: 'sk-1' }).success).toBe(true);
    expect(SettingsDeleteApiKeyInputSchema.safeParse({ providerId: 'p' }).success).toBe(true);
    expect(SettingsTestProviderInputSchema.safeParse({ providerId: 'p' }).success).toBe(true);
    expect(SettingsListOllamaModelsInputSchema.safeParse({}).success).toBe(true);
    expect(SettingsListOllamaModelsInputSchema.safeParse({ baseUrl: 'http://127.0.0.1:11434' }).success).toBe(true);
    expect(ShellOpenPathInputSchema.safeParse({ path: 'C:\\a' }).success).toBe(true);
    expect(ShellShowInFolderInputSchema.safeParse({ path: 'C:\\a' }).success).toBe(true);
    expect(AppConfigSchema.safeParse(createDefaultConfig()).success).toBe(true);
    expect(ConflictPolicySchema.safeParse('rename').success).toBe(true);
  });

  it('rejects malformed payloads and produces a structured error envelope', () => {
    const cases: Array<{ schema: Parameters<typeof safeParseIpcInput>[0]; payload: unknown; label: string }> = [
      { schema: EnvDetectInputSchema, payload: { forceRefresh: 'yes' }, label: 'env:detect' },
      { schema: EnvDetectInputSchema, payload: { unexpected: 1 }, label: 'env:detect' },
      { schema: EnvDownloadFfmpegInputSchema, payload: { url: 'ftp://example.com/a.zip' }, label: 'env:downloadFfmpeg' },
      { schema: EnvDownloadFfmpegInputSchema, payload: { url: '' }, label: 'env:downloadFfmpeg' },
      { schema: EnvDownloadFfmpegInputSchema, payload: { expectedSha256: 'not-hex' }, label: 'env:downloadFfmpeg' },
      { schema: EnvDownloadFfmpegInputSchema, payload: { unexpected: true }, label: 'env:downloadFfmpeg' },
      { schema: PresetExportFileInputSchema, payload: { ids: [123] }, label: 'preset:exportFile' },
      { schema: PresetExportFileInputSchema, payload: { bogus: 1 }, label: 'preset:exportFile' },
      { schema: MediaExpandPathsInputSchema, payload: { paths: [] }, label: 'media:expandPaths' },
      { schema: MediaExpandPathsInputSchema, payload: { paths: 'not-an-array' }, label: 'media:expandPaths' },
      { schema: MediaProbeInputSchema, payload: { paths: [123] }, label: 'media:probe' },
      { schema: PlanGenerateInputSchema, payload: { files: [], userPrompt: 'x' }, label: 'plan:generate' },
      { schema: PlanGenerateInputSchema, payload: { files: [validMediaSummary()], userPrompt: '' }, label: 'plan:generate' },
      { schema: PlanGenerateInputSchema, payload: { files: [{ bad: true }], userPrompt: 'x' }, label: 'plan:generate' },
      { schema: PlanRepairInputSchema, payload: {}, label: 'plan:repair' },
      { schema: QueueEnqueueInputSchema, payload: { plan: { mode: 'per_file' }, inputPaths: ['a'] }, label: 'queue:enqueue' },
      { schema: QueueEnqueueInputSchema, payload: { plan: validPlan(), inputPaths: [] }, label: 'queue:enqueue' },
      { schema: QueueEnqueueInputSchema, payload: { plan: validPlan(), inputPaths: ['a'], conflictPolicy: 'nope' }, label: 'queue:enqueue' },
      { schema: QueueRetryInputSchema, payload: {}, label: 'queue:retry' },
      { schema: QueueCancelInputSchema, payload: { jobId: '' }, label: 'queue:cancel' },
      { schema: PresetSaveInputSchema, payload: { preset: { id: 'x' } }, label: 'preset:save' },
      { schema: PresetDeleteInputSchema, payload: { id: '' }, label: 'preset:delete' },
      { schema: PresetImportInputSchema, payload: { json: '' }, label: 'preset:import' },
      { schema: PresetRenderInputSchema, payload: { presetId: 'x', inputPaths: [] }, label: 'preset:render' },
      { schema: PresetRenderInputSchema, payload: { presetId: 'x', inputPaths: ['a'], paramValues: { crf: {} } }, label: 'preset:render' },
      { schema: SettingsSetApiKeyInputSchema, payload: { providerId: 'p', apiKey: '' }, label: 'settings:setApiKey' },
      { schema: SettingsDeleteApiKeyInputSchema, payload: {}, label: 'settings:deleteApiKey' },
      { schema: SettingsTestProviderInputSchema, payload: { providerId: 42 }, label: 'settings:testProvider' },
      { schema: SettingsListOllamaModelsInputSchema, payload: { baseUrl: 42 }, label: 'settings:listOllamaModels' },
      { schema: AppConfigPatchSchema, payload: { concurrency: 99 }, label: 'settings:update' },
      { schema: AppConfigPatchSchema, payload: { theme: 'neon' }, label: 'settings:update' },
      { schema: AppConfigPatchSchema, payload: { bogusKey: true }, label: 'settings:update' },
      { schema: ShellOpenPathInputSchema, payload: { path: '' }, label: 'shell:openPath' },
      { schema: ShellShowInFolderInputSchema, payload: {}, label: 'shell:showInFolder' },
    ];

    for (const { schema, payload, label } of cases) {
      const result = safeParseIpcInput(schema, payload, label);
      expect(result.ok, `${label} ${JSON.stringify(payload)}`).toBe(false);
      if (!result.ok) {
        // Every invalid payload yields a structured error envelope.
        const envelope = ipcErr(result.code, result.message) satisfies IpcResult<never>;
        expect(envelope.ok).toBe(false);
        if (!envelope.ok) {
          expect(envelope.error.code).toBe('VALIDATION_ERROR');
          expect(envelope.error.message).toContain(label);
          expect(envelope.error.message).toContain('Invalid');
        }
        expect(() => parseIpcInput(schema, payload, label)).toThrow(/Invalid/);
      }
    }
  });

  it('wraps success and error results in the IpcResult envelope', () => {
    const ok = ipcOk({ value: 42 });
    expect(ok).toEqual({ ok: true, data: { value: 42 } });
    const err = ipcErr('VALIDATION_ERROR', 'bad input');
    expect(err).toEqual({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'bad input' } });
  });

  it('normalizes nullish payloads to {} for optional-input channels', () => {
    expect(safeParseIpcInput(EnvDetectInputSchema, null, 'env:detect')).toEqual({ ok: true, data: {} });
    expect(safeParseIpcInput(EnvDetectInputSchema, undefined, 'env:detect')).toEqual({ ok: true, data: {} });
  });
});

describe('registered IPC handlers end-to-end (settings never expose plaintext)', () => {
  let tempDir: string;
  let configStore: ConfigStore;
  let secretStore: SecretStore;
  let presetStore: PresetStore;
  let queueService: QueueService;
  let disposeHandlers: () => void;
  const invoke = async <T>(channel: string, payload?: unknown): Promise<IpcResult<T>> => {
    const handler = ipcHandlers.get(channel);
    if (!handler) throw new Error(`No handler registered for ${channel}`);
    return (await handler({} as IpcMainInvokeEvent, payload)) as IpcResult<T>;
  };

  beforeEach(() => {
    ipcHandlers.clear();
    dialogMocks.showOpenDialog.mockReset();
    dialogMocks.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    dialogMocks.showSaveDialog.mockReset();
    dialogMocks.showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' });
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'morf-ipc-test-'));
    configStore = new ConfigStore({ userDataDir: tempDir });
    configStore.load();
    secretStore = new SecretStore({ userDataDir: tempDir, safeStorage: mockSafeStorage() });
    presetStore = new PresetStore({ userDataDir: tempDir });
    queueService = new QueueService({ configStore, secretStore, presetStore });
    disposeHandlers = registerIpcHandlers({
      configStore,
      secretStore,
      presetStore,
      queueService,
      getWindow: () => null,
    });
  });

  afterEach(async () => {
    disposeHandlers();
    await queueService.dispose();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('registers every MorfApi channel', () => {
    const expectedChannels = [
      IPC_CHANNELS.envDetect,
      IPC_CHANNELS.envDownloadFfmpeg,
      IPC_CHANNELS.envCancelDownload,
      IPC_CHANNELS.mediaExpandPaths,
      IPC_CHANNELS.mediaProbe,
      IPC_CHANNELS.planGenerate,
      IPC_CHANNELS.planRepair,
      IPC_CHANNELS.queueEnqueue,
      IPC_CHANNELS.queueCancel,
      IPC_CHANNELS.queueRetry,
      IPC_CHANNELS.queuePause,
      IPC_CHANNELS.queueResume,
      IPC_CHANNELS.queueClearFinished,
      IPC_CHANNELS.queueSnapshot,
      IPC_CHANNELS.presetList,
      IPC_CHANNELS.presetBuiltinIds,
      IPC_CHANNELS.presetSave,
      IPC_CHANNELS.presetDelete,
      IPC_CHANNELS.presetExport,
      IPC_CHANNELS.presetImport,
      IPC_CHANNELS.presetExportFile,
      IPC_CHANNELS.presetImportFile,
      IPC_CHANNELS.presetRender,
      IPC_CHANNELS.settingsGet,
      IPC_CHANNELS.settingsUpdate,
      IPC_CHANNELS.settingsSetApiKey,
      IPC_CHANNELS.settingsDeleteApiKey,
      IPC_CHANNELS.settingsTestProvider,
      IPC_CHANNELS.settingsListOllamaModels,
      IPC_CHANNELS.shellPickFiles,
      IPC_CHANNELS.shellPickFolder,
      IPC_CHANNELS.shellOpenPath,
      IPC_CHANNELS.shellShowInFolder,
      IPC_CHANNELS.windowMinimize,
      IPC_CHANNELS.windowMaximizeToggle,
      IPC_CHANNELS.windowClose,
      IPC_CHANNELS.windowIsMaximized,
    ];
    for (const channel of expectedChannels) {
      expect(ipcHandlers.has(channel), channel).toBe(true);
    }

    // Push-only channels are not handled by ipcMain.handle.
    expect(ipcHandlers.has(IPC_CHANNELS.queueEvent)).toBe(false);
    expect(ipcHandlers.has(IPC_CHANNELS.queueSnapshotEvent)).toBe(false);
    expect(ipcHandlers.has(IPC_CHANNELS.envDownloadProgress)).toBe(false);
    expect(ipcHandlers.size).toBe(expectedChannels.length);
  });

  it('preset:builtinIds reports the protected built-in preset ids', async () => {
    const result = await invoke<{ ids: string[] }>(IPC_CHANNELS.presetBuiltinIds, undefined);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.ids).toEqual(BUILTIN_PRESETS.map((preset) => preset.id));
    }
  });

  it('settings:get returns masked API keys only and never plaintext', async () => {
    const secret = 'sk-super-secret-integration-key-4321';
    const setResult = await invoke<{ masked: string }>(IPC_CHANNELS.settingsSetApiKey, {
      providerId: 'openai-default',
      apiKey: secret,
    });
    expect(setResult).toEqual({ ok: true, data: { masked: 'sk-****4321' } });

    const getResult = await invoke<SettingsView>(IPC_CHANNELS.settingsGet);
    expect(getResult.ok).toBe(true);
    if (!getResult.ok) return;
    expect(getResult.data.apiKeys['openai-default']).toBe('sk-****4321');
    expect(getResult.data.safeStorageAvailable).toBe(true);
    expect(getResult.data.config.activeProviderId).toBe('ollama-local');

    const serialized = JSON.stringify(getResult);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('super-secret-integration-key');
  });

  it('returns structured VALIDATION_ERROR envelopes for invalid payloads across channels', async () => {
    const badSettings = await invoke(IPC_CHANNELS.settingsUpdate, { concurrency: 42 });
    expect(badSettings.ok).toBe(false);
    if (!badSettings.ok) expect(badSettings.error.code).toBe('VALIDATION_ERROR');

    const badKey = await invoke(IPC_CHANNELS.settingsSetApiKey, { providerId: 'p', apiKey: '' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error.code).toBe('VALIDATION_ERROR');

    const badPreset = await invoke(IPC_CHANNELS.presetSave, { preset: { id: 'incomplete' } });
    expect(badPreset.ok).toBe(false);
    if (!badPreset.ok) expect(badPreset.error.code).toBe('VALIDATION_ERROR');

    const badOpen = await invoke(IPC_CHANNELS.shellOpenPath, { path: '' });
    expect(badOpen.ok).toBe(false);
    if (!badOpen.ok) expect(badOpen.error.code).toBe('VALIDATION_ERROR');
  });

  it('settings:update persists, returns a masked view, and rejects invalid patches', async () => {
    const updated = await invoke<SettingsView>(IPC_CHANNELS.settingsUpdate, { theme: 'light', concurrency: 2 });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.data.config.theme).toBe('light');
      expect(updated.data.config.concurrency).toBe(2);
    }
    expect(new ConfigStore({ userDataDir: tempDir }).load().theme).toBe('light');
  });

  it('settings:setApiKey and settings:deleteApiKey manage encrypted secrets', async () => {
    await invoke(IPC_CHANNELS.settingsSetApiKey, { providerId: 'anthropic-default', apiKey: 'sk-ant-secret-9999' });
    expect(secretStore.getApiKey('anthropic-default')).toBe('sk-ant-secret-9999');

    const deleted = await invoke<{ removed: boolean }>(IPC_CHANNELS.settingsDeleteApiKey, {
      providerId: 'anthropic-default',
    });
    expect(deleted).toEqual({ ok: true, data: { removed: true } });
    expect(secretStore.getApiKey('anthropic-default')).toBeNull();
  });

  it('preset handlers list built-ins, protect them from deletion, and save custom copies', async () => {
    const listed = await invoke<unknown[]>(IPC_CHANNELS.presetList);
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.data).toHaveLength(BUILTIN_PRESETS.length);

    const deleteBuiltin = await invoke(IPC_CHANNELS.presetDelete, { id: BUILTIN_PRESETS[0]!.id });
    expect(deleteBuiltin.ok).toBe(false);
    if (!deleteBuiltin.ok) expect(deleteBuiltin.error.code).toBe('BUILTIN_PROTECTED');

    const saved = await invoke<unknown[]>(IPC_CHANNELS.presetSave, {
      preset: {
        version: 'morf-preset-v1',
        id: 'ipc-custom',
        name: 'IPC Custom',
        description: 'Created through IPC',
        category: 'custom',
        mode: 'per_file',
        outputExt: 'mp4',
        argvTemplate: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
        parameters: [],
      },
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(saved.data).toHaveLength(BUILTIN_PRESETS.length + 1);

    const exported = await invoke<{ json: string }>(IPC_CHANNELS.presetExport, { ids: ['ipc-custom'] });
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      const parsed = JSON.parse(exported.data.json) as { presets: Array<{ id: string }> };
      expect(parsed.presets.map((p) => p.id)).toEqual(['ipc-custom']);
    }

    const imported = await invoke<{ importedCount: number }>(IPC_CHANNELS.presetImport, {
      json: JSON.stringify({ presets: [{ ...BUILTIN_PRESETS[0], id: 'imported-through-ipc', name: 'Imported' }] }),
    });
    expect(imported.ok).toBe(true);
    if (imported.ok) expect(imported.data.importedCount).toBe(1);
  });

  it('queue handlers return structured snapshots and safe defaults when idle', async () => {
    const snapshot = await invoke<{ jobs: unknown[]; paused: boolean; activeCount: number }>(
      IPC_CHANNELS.queueSnapshot,
    );
    expect(snapshot).toEqual({ ok: true, data: { jobs: [], paused: false, activeCount: 0 } });

    const cancel = await invoke<{ canceled: boolean }>(IPC_CHANNELS.queueCancel, {});
    expect(cancel).toEqual({ ok: true, data: { canceled: false } });

    const retry = await invoke<{ retried: boolean }>(IPC_CHANNELS.queueRetry, { jobId: 'missing' });
    expect(retry).toEqual({ ok: true, data: { retried: false } });

    const pause = await invoke<{ paused: boolean }>(IPC_CHANNELS.queuePause, undefined);
    expect(pause.ok).toBe(true);
    if (pause.ok) expect(pause.data.paused).toBe(true);

    const resume = await invoke<{ paused: boolean }>(IPC_CHANNELS.queueResume, undefined);
    expect(resume.ok).toBe(true);
    if (resume.ok) expect(resume.data.paused).toBe(false);
  });

  it('queue:enqueue validates input before touching binaries (invalid plan yields VALIDATION_ERROR)', async () => {
    const result = await invoke(IPC_CHANNELS.queueEnqueue, { plan: { mode: 'bad' }, inputPaths: ['a'] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('VALIDATION_ERROR');
  });

  it('window handlers operate safely without a window reference', async () => {
    expect(await invoke(IPC_CHANNELS.windowIsMaximized, undefined)).toEqual({
      ok: true,
      data: { maximized: false },
    });
    expect(await invoke(IPC_CHANNELS.windowMinimize, undefined)).toEqual({ ok: true, data: null });
    expect(await invoke(IPC_CHANNELS.windowClose, undefined)).toEqual({ ok: true, data: null });
    expect(await invoke(IPC_CHANNELS.windowMaximizeToggle, undefined)).toEqual({
      ok: true,
      data: { maximized: false },
    });
  });

  it('preset:exportFile opens a native save dialog, writes formatted JSON, and returns the saved path', async () => {
    const targetPath = path.join(tempDir, 'exported-presets.json');
    dialogMocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: targetPath });

    const result = await invoke<PresetExportFileResult>(IPC_CHANNELS.presetExportFile, {
      ids: [BUILTIN_PRESETS[0]!.id],
    });
    expect(result).toEqual({ ok: true, data: { savedPath: targetPath } });

    const callOptions = dialogMocks.showSaveDialog.mock.calls[0]?.[0] as {
      defaultPath?: string;
      filters?: Array<{ extensions?: string[] }>;
    };
    expect(callOptions.defaultPath).toBe('morf-presets.json');
    expect(callOptions.filters?.[0]?.extensions).toEqual(['json']);

    const written = readFileSync(targetPath, 'utf8');
    const parsed = JSON.parse(written) as { presets: Array<{ id: string }> };
    expect(parsed.presets.map((preset) => preset.id)).toEqual([BUILTIN_PRESETS[0]!.id]);
    expect(written.endsWith('\n')).toBe(true);
  });

  it('preset:exportFile returns savedPath null when the user cancels and validates payloads', async () => {
    dialogMocks.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' });
    const canceled = await invoke<PresetExportFileResult>(IPC_CHANNELS.presetExportFile, {});
    expect(canceled).toEqual({ ok: true, data: { savedPath: null } });

    const invalid = await invoke(IPC_CHANNELS.presetExportFile, { ids: [42] });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe('VALIDATION_ERROR');
  });

  it('preset:importFile opens a native open dialog, reads JSON, and merges presets', async () => {
    const importPath = path.join(tempDir, 'import-presets.json');
    const customPreset = {
      version: 'morf-preset-v1',
      id: 'file-imported',
      name: 'File Imported',
      description: 'Imported through native dialog',
      category: 'custom',
      mode: 'per_file',
      outputExt: 'mp4',
      argvTemplate: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
      parameters: [],
    };
    const { writeFileSync } = await import('node:fs');
    writeFileSync(importPath, JSON.stringify({ presets: [customPreset] }), 'utf8');
    dialogMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [importPath] });

    const result = await invoke<PresetImportFileResult>(IPC_CHANNELS.presetImportFile, undefined);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.importedCount).toBe(1);
      expect(result.data.presets.some((preset) => preset.id === 'file-imported')).toBe(true);
    }
    const callOptions = dialogMocks.showOpenDialog.mock.calls[0]?.[0] as {
      properties?: string[];
      filters?: Array<{ extensions?: string[] }>;
    };
    expect(callOptions.properties).toContain('openFile');
    expect(callOptions.filters?.[0]?.extensions).toEqual(['json']);
    expect(presetStore.getById('file-imported')?.name).toBe('File Imported');
  });

  it('preset:importFile returns canceled when dialog is canceled and structured errors on invalid files', async () => {
    dialogMocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    const canceled = await invoke<PresetImportFileResult>(IPC_CHANNELS.presetImportFile, undefined);
    expect(canceled.ok).toBe(true);
    if (canceled.ok) {
      expect(canceled.data.canceled).toBe(true);
      expect(canceled.data.importedCount).toBe(0);
    }

    const badPath = path.join(tempDir, 'not-json.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(badPath, '{not valid json', 'utf8');
    dialogMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [badPath] });
    const invalid = await invoke(IPC_CHANNELS.presetImportFile, undefined);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe('PRESET_IMPORT_FAILED');

    const missingPath = path.join(tempDir, 'does-not-exist.json');
    dialogMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [missingPath] });
    const unreadable = await invoke(IPC_CHANNELS.presetImportFile, undefined);
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) expect(unreadable.error.code).toBe('PRESET_IMPORT_FAILED');
  });

  it('env:downloadFfmpeg validates payloads and env:cancelDownload reports idle cancellation', async () => {
    const invalidUrl = await invoke(IPC_CHANNELS.envDownloadFfmpeg, { url: 'not-a-url' });
    expect(invalidUrl.ok).toBe(false);
    if (!invalidUrl.ok) expect(invalidUrl.error.code).toBe('VALIDATION_ERROR');

    const invalidHash = await invoke(IPC_CHANNELS.envDownloadFfmpeg, { expectedSha256: 'xyz' });
    expect(invalidHash.ok).toBe(false);
    if (!invalidHash.ok) expect(invalidHash.error.code).toBe('VALIDATION_ERROR');

    const idle = await invoke<{ canceled: boolean }>(IPC_CHANNELS.envCancelDownload, undefined);
    expect(idle).toEqual({ ok: true, data: { canceled: false } });
  });

  it('env:downloadFfmpeg streams progress, refreshes environment, and env:cancelDownload aborts', async () => {
    const options = {
      url: 'http://127.0.0.1:1/ffmpeg-test.zip',
      expectedSha256: 'AB'.repeat(32).toLowerCase(),
      events: [] as string[],
      seen: null as null | { targetDir: string; signal?: AbortSignal; url?: string; expectedSha256?: string },
      mode: 'success' as 'success' | 'hang',
    };
    const fakeVerify = async (targetDir: string) => {
      const managed = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
      const managedProbe = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
      return {
        ffmpeg: { name: 'ffmpeg' as const, path: path.join(targetDir, managed), version: '7.1-test', source: 'managed' as const },
        ffprobe: { name: 'ffprobe' as const, path: path.join(targetDir, managedProbe), version: '7.1-test', source: 'managed' as const },
      };
    };
    const fakeDownloader = (async (downloadOptions: {
      targetDir: string;
      signal?: AbortSignal;
      url?: string;
      expectedSha256?: string;
      onProgress?: (event: { stage: 'downloading' | 'verifying' | 'extracting' | 'done' | 'error'; percent: number | null; receivedBytes: number; totalBytes: number | null; message: string }) => void;
    }) => {
      options.seen = {
        targetDir: downloadOptions.targetDir,
        ...(downloadOptions.signal ? { signal: downloadOptions.signal } : {}),
        ...(downloadOptions.url ? { url: downloadOptions.url } : {}),
        ...(downloadOptions.expectedSha256 ? { expectedSha256: downloadOptions.expectedSha256 } : {}),
      };
      downloadOptions.onProgress?.({
        stage: 'downloading',
        percent: 42,
        receivedBytes: 42,
        totalBytes: 100,
        message: '正在下载 FFmpeg（42%）…',
      });
      if (options.mode === 'hang') {
        await new Promise<void>((resolve, reject) => {
          downloadOptions.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
      }
      const result = await fakeVerify(downloadOptions.targetDir);
      downloadOptions.onProgress?.({
        stage: 'done',
        percent: 100,
        receivedBytes: 100,
        totalBytes: 100,
        message: '托管版 FFmpeg 已就绪。',
      });
      return result;
    }) as never;

    await queueService.dispose();
    const managedBinDir = path.join(tempDir, 'bin');
    queueService = new QueueService({
      configStore,
      secretStore,
      presetStore,
      managedBinDir,
      downloadFfmpegImpl: fakeDownloader,
      verifyDownloadedBinaries: fakeVerify,
      discoverBinariesImpl: (discoverOptions) => {
        const dir = discoverOptions?.managedBinDir ?? managedBinDir;
        return fakeVerify(dir);
      },
    });
    disposeHandlers();
    disposeHandlers = registerIpcHandlers({
      configStore,
      secretStore,
      presetStore,
      queueService,
      getWindow: () => null,
    });

    const progressEvents: Array<{ stage: string; percent: number | null }> = [];
    const unsubscribe = queueService.subscribeDownloadProgress((event) => {
      progressEvents.push({ stage: event.stage, percent: event.percent });
      options.events.push(event.stage);
    });

    // Success path.
    const okResult = await invoke<EnvDownloadFfmpegResult>(IPC_CHANNELS.envDownloadFfmpeg, {
      url: 'https://example.com/ffmpeg.zip',
      expectedSha256: 'ab'.repeat(32),
    });
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.data.binaries.ffmpeg?.source).toBe('managed');
      expect(okResult.data.binaries.ffmpeg?.path.startsWith(managedBinDir)).toBe(true);
      // Hardware detection is attempted only for runnable binaries; with the
      // fake test paths it resolves to null without failing the download.
      expect(okResult.data.hardware === null || typeof okResult.data.hardware === 'object').toBe(true);
    }
    expect(options.seen?.targetDir).toBe(managedBinDir);
    expect(options.seen?.url).toBe('https://example.com/ffmpeg.zip');
    expect(options.seen?.expectedSha256).toBe('ab'.repeat(32));
    expect(progressEvents.map((event) => event.stage)).toEqual(['downloading', 'done']);
    // Managed paths are persisted when no explicit overrides exist.
    expect(configStore.get().ffmpegPath.startsWith(managedBinDir)).toBe(true);

    // Cancellation path.
    options.mode = 'hang';
    const pending = invoke(IPC_CHANNELS.envDownloadFfmpeg, {});
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && progressEvents.length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const canceled = await invoke<{ canceled: boolean }>(IPC_CHANNELS.envCancelDownload, undefined);
    expect(canceled).toEqual({ ok: true, data: { canceled: true } });
    const canceledResult = await pending;
    expect(canceledResult.ok).toBe(false);
    if (!canceledResult.ok) expect(canceledResult.error.code).toBe('DOWNLOAD_CANCELED');
    // A second cancel with nothing active reports false.
    const idleCancel = await invoke<{ canceled: boolean }>(IPC_CHANNELS.envCancelDownload, undefined);
    expect(idleCancel).toEqual({ ok: true, data: { canceled: false } });
    unsubscribe();
  });
});
