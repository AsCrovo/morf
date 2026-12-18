import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const ipcHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel);
    },
  },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  shell: { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() },
  BrowserWindow: class {},
}));

import { discoverBinaries, runExecutable } from '@morf/core';

import { IPC_CHANNELS } from '../src/shared/ipc';
import type { IpcResult, QueueSnapshot } from '../src/shared/ipc';
import { ConfigStore } from '../src/main/config-store';
import { registerIpcHandlers } from '../src/main/ipc-handlers';
import { PresetStore } from '../src/main/preset-store';
import { QueueService } from '../src/main/queue-service';
import type { SafeStorageAdapter } from '../src/main/secret-store';
import { SecretStore } from '../src/main/secret-store';

function mockSafeStorage(): SafeStorageAdapter {
  const flip = (buffer: Buffer): Buffer => {
    const out = Buffer.alloc(buffer.length);
    for (let i = 0; i < buffer.length; i += 1) out[i] = (buffer[i] as number) ^ 0x66;
    return out;
  };
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => flip(Buffer.from(plain, 'utf8')),
    decryptString: (encrypted: Buffer) => flip(encrypted).toString('utf8'),
  };
}

let tempDir: string;
let inputDir: string;
let sourceMp4: string;
let queueService: QueueService;
let disposeHandlers: () => void;
let binariesAvailable = false;

const invoke = async <T>(channel: string, payload?: unknown): Promise<IpcResult<T>> => {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return (await handler({} as IpcMainInvokeEvent, payload)) as IpcResult<T>;
};

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'morf-e2e-ipc-'));
  inputDir = path.join(tempDir, 'inputs');
  const binaries = await discoverBinaries();
  binariesAvailable = Boolean(binaries.ffmpeg && binaries.ffprobe);
  if (!binariesAvailable || !binaries.ffmpeg) return;

  // Generate a short synthetic test clip so the full pipeline can run.
  const { mkdirSync } = await import('node:fs');
  mkdirSync(inputDir, { recursive: true });
  sourceMp4 = path.join(inputDir, 'sample.mp4');
  await runExecutable(binaries.ffmpeg.path, [
    '-hide_banner',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=1:size=160x120:rate=15',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    sourceMp4,
  ]);

  const configStore = new ConfigStore({ userDataDir: path.join(tempDir, 'userdata') });
  configStore.load();
  configStore.update({ concurrency: 1, autoRepair: false, maxRepairAttempts: 0 });
  const secretStore = new SecretStore({
    userDataDir: path.join(tempDir, 'userdata'),
    safeStorage: mockSafeStorage(),
  });
  const presetStore = new PresetStore({ userDataDir: path.join(tempDir, 'userdata') });
  queueService = new QueueService({ configStore, secretStore, presetStore });
  disposeHandlers = registerIpcHandlers({
    configStore,
    secretStore,
    presetStore,
    queueService,
    getWindow: () => null,
  });
});

afterAll(async () => {
  disposeHandlers?.();
  await queueService?.dispose();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe('End-to-end IPC -> QueueService -> ffmpeg pipeline', () => {
  it('probes a real clip, renders a preset to a plan, enqueues, runs, verifies, and exposes logs', async () => {
    if (!binariesAvailable) {
      // Host without FFmpeg: keep the test green but assert the graceful path.
      const probe = await invoke(IPC_CHANNELS.mediaProbe, { paths: ['C:\\missing.mp4'] });
      expect(probe.ok).toBe(false);
      return;
    }

    // 1. media:probe through the IPC handler.
    const probe = await invoke<{
      files: Array<{ path: string; fileName: string; videoStreams: unknown[] }>;
      errors: Array<{ path: string; error: string }>;
    }>(
      IPC_CHANNELS.mediaProbe,
      { paths: [sourceMp4] },
    );
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.data.files).toHaveLength(1);
    expect(probe.data.files[0]?.fileName).toBe('sample.mp4');
    expect(probe.data.files[0]?.videoStreams.length).toBeGreaterThan(0);
    expect(probe.data.errors).toHaveLength(0);

    // 2. preset:render produces a guard-valid plan for the probed input.
    const renderResult = await invoke<{ jobs: Array<{ id: string; argv: string[] }> }>(
      IPC_CHANNELS.presetRender,
      {
        presetId: 'lossless-trim',
        inputPaths: [sourceMp4],
        outputDir: path.join(tempDir, 'outputs'),
        paramValues: { start: '00:00:00', end: '00:00:00.5' },
      },
    );
    expect(renderResult.ok).toBe(true);
    if (!renderResult.ok) return;
    const plan = renderResult.data;

    // 3. queue:enqueue -> ffmpeg runs for real.
    const enqueue = await invoke<{ jobIds: string[] }>(IPC_CHANNELS.queueEnqueue, {
      plan,
      inputPaths: [sourceMp4],
      autoRepair: false,
    });
    expect(enqueue.ok).toBe(true);
    if (!enqueue.ok) return;
    expect(enqueue.data.jobIds.length).toBe(plan.jobs.length);
    const jobId = enqueue.data.jobIds[0] as string;

    // 4. Wait for the job to reach a terminal state via queue:snapshot.
    const deadline = Date.now() + 30_000;
    let record: QueueSnapshot['jobs'][number] | undefined;
    while (Date.now() < deadline) {
      const snap = await invoke<QueueSnapshot>(IPC_CHANNELS.queueSnapshot);
      if (snap.ok) {
        record = snap.data.jobs.find((job) => job.id === jobId);
        if (record && ['succeeded', 'failed', 'canceled'].includes(record.state)) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(record?.state).toBe('succeeded');
    expect(record?.verification?.valid).toBe(true);
    expect(record?.outputPath).toBeTruthy();
    const outputPath = record?.outputPath as string;

    // 5. The produced output probes cleanly through the service helper.
    expect(await queueService.verifyOutput(outputPath)).toBe(true);

    // 6. Output sits inside the configured subfolder next to the input.
    expect(path.dirname(outputPath)).toBe(path.join(inputDir, 'morf-output'));

    // 7. Log drawer data: the resolved argv line was emitted.
    expect(record?.stderrTail).toBeDefined();

    // 8. clearFinished works once idle.
    const cleared = await invoke<QueueSnapshot>(IPC_CHANNELS.queueClearFinished);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect(cleared.data.jobs).toHaveLength(0);
  }, 60_000);
});
