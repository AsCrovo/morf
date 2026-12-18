import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BUILTIN_PRESETS, ExecutionPlanSchema } from '@morf/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ConfigStore } from '../src/main/config-store';
import { PresetStore } from '../src/main/preset-store';
import { QueueService } from '../src/main/queue-service';
import type { SafeStorageAdapter } from '../src/main/secret-store';
import { SecretStore } from '../src/main/secret-store';

function mockSafeStorage(): SafeStorageAdapter {
  const flip = (buffer: Buffer): Buffer => {
    const out = Buffer.alloc(buffer.length);
    for (let i = 0; i < buffer.length; i += 1) out[i] = (buffer[i] as number) ^ 0x77;
    return out;
  };
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => flip(Buffer.from(plain, 'utf8')),
    decryptString: (encrypted: Buffer) => flip(encrypted).toString('utf8'),
  };
}

function validPlan(id = 'job-1'): ReturnType<typeof ExecutionPlanSchema.parse> {
  return ExecutionPlanSchema.parse({
    mode: 'per_file',
    summary: 'Remux',
    warnings: [],
    usedHardwareAccel: null,
    jobs: [
      {
        id,
        title: 'Remux',
        inputIndices: [0],
        outputFileName: 'out.mkv',
        outputExt: 'mkv',
        argv: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
        riskLevel: 'safe',
        explanation: 'Remux only',
      },
    ],
  });
}

let tempDir: string;
let configStore: ConfigStore;
let secretStore: SecretStore;
let presetStore: PresetStore;

function makeService(fetchImpl?: typeof fetch): QueueService {
  return new QueueService({
    configStore,
    secretStore,
    presetStore,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'morf-queue-test-'));
  configStore = new ConfigStore({ userDataDir: tempDir });
  configStore.load();
  secretStore = new SecretStore({ userDataDir: tempDir, safeStorage: mockSafeStorage() });
  presetStore = new PresetStore({ userDataDir: tempDir });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('QueueService output directory resolution', () => {
  it('uses a subfolder next to the first input by default', () => {
    const service = makeService();
    const resolved = service.resolveOutputDir('C:\\media\\clips\\a.mp4');
    expect(resolved).toBe(path.join(path.dirname(path.resolve('C:\\media\\clips\\a.mp4')), 'morf-output'));
  });

  it('uses the custom output directory when configured', () => {
    const service = makeService();
    configStore.update({ outputDirMode: 'custom', customOutputDir: path.join(tempDir, 'custom-out') });
    expect(service.resolveOutputDir('C:\\media\\a.mp4')).toBe(path.join(tempDir, 'custom-out'));
  });

  it('prefers an explicit outputDir argument over settings', () => {
    const service = makeService();
    configStore.update({ outputDirMode: 'custom', customOutputDir: path.join(tempDir, 'custom-out') });
    const explicit = path.join(tempDir, 'explicit');
    expect(service.resolveOutputDir('C:\\media\\a.mp4', explicit)).toBe(explicit);
  });

  it('falls back to the default subfolder when custom mode has an empty directory', () => {
    const service = makeService();
    configStore.update({ outputDirMode: 'custom', customOutputDir: '' });
    const resolved = service.resolveOutputDir('C:\\media\\a.mp4');
    expect(resolved.endsWith('morf-output')).toBe(true);
  });
});

describe('QueueService preset rendering', () => {
  it('renders a built-in preset into a guard-valid ExecutionPlan', async () => {
    const service = makeService();
    const result = await service.renderPresetPlan({
      presetId: 'editing-mp4-h264',
      inputPaths: ['C:\\media\\clip.mp4'],
      outputDir: path.join(tempDir, 'out'),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.mode).toBe('per_file');
      expect(result.data.jobs).toHaveLength(1);
      expect(result.data.jobs[0]?.outputFileName).toContain('_editing');
      expect(result.data.jobs[0]?.argv).toContain('-c:v');
      expect(result.data.jobs[0]?.argv).toContain('{{OUTPUT}}');
    }
  });

  it('applies parameter overrides when rendering', async () => {
    const service = makeService();
    const result = await service.renderPresetPlan({
      presetId: 'editing-mp4-h264',
      inputPaths: ['C:\\media\\clip.mp4'],
      outputDir: path.join(tempDir, 'out'),
      paramValues: { crf: 28, audioBitrate: '128k' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const argv = result.data.jobs[0]?.argv ?? [];
      const crfIndex = argv.indexOf('-crf');
      expect(crfIndex).toBeGreaterThan(-1);
      expect(argv[crfIndex + 1]).toBe('28');
    }
  });

  it('warns on destructive presets and merge_all presets', async () => {
    const service = makeService();
    const destructive = await service.renderPresetPlan({
      presetId: 'extract-audio',
      inputPaths: ['C:\\media\\clip.mp4'],
      outputDir: path.join(tempDir, 'out'),
    });
    expect(destructive.ok).toBe(true);
    if (destructive.ok) {
      expect(destructive.data.warnings.some((w) => w.includes('-an'))).toBe(true);
    }

    const merge = await service.renderPresetPlan({
      presetId: 'lossless-concat',
      inputPaths: ['C:\\media\\list.txt'],
      outputDir: path.join(tempDir, 'out'),
    });
    expect(merge.ok).toBe(true);
    if (merge.ok) {
      expect(merge.data.mode).toBe('merge_all');
      expect(merge.data.warnings.length).toBeGreaterThan(0);
    }
  });

  it('returns PRESET_NOT_FOUND for unknown preset ids and PRESET_RENDER_FAILED for bad params', async () => {
    const service = makeService();
    const missing = await service.renderPresetPlan({
      presetId: 'does-not-exist',
      inputPaths: ['C:\\a.mp4'],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('PRESET_NOT_FOUND');

    // A preset that references an undeclared parameter must fail cleanly.
    const broken = await presetStore.save({
      version: 'morf-preset-v1',
      id: 'broken-param-preset',
      name: 'Broken',
      description: 'References a missing param',
      category: 'custom',
      mode: 'per_file',
      outputExt: 'mp4',
      argvTemplate: ['-i', '{{INPUT_0}}', '-crf', '{{missingParam}}', '{{OUTPUT}}'],
      parameters: [],
    });
    expect(broken.ok).toBe(true);
    const failed = await service.renderPresetPlan({
      presetId: 'broken-param-preset',
      inputPaths: ['C:\\a.mp4'],
      outputDir: path.join(tempDir, 'out'),
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe('PRESET_RENDER_FAILED');
  });

  it('renders every built-in preset without throwing', async () => {
    const service = makeService();
    for (const preset of BUILTIN_PRESETS) {
      const inputs = preset.mode === 'merge_all' ? ['C:\\media\\a.mp4', 'C:\\media\\b.srt'] : ['C:\\media\\a.mp4'];
      const result = await service.renderPresetPlan({
        presetId: preset.id,
        inputPaths: inputs,
        outputDir: path.join(tempDir, 'out'),
      });
      expect(result.ok, preset.id).toBe(true);
    }
  });
});

describe('QueueService environment & queue lifecycle', () => {
  it('returns an idle snapshot and handles controls safely before any queue exists', async () => {
    const service = makeService();
    expect(service.snapshot()).toEqual({
      ok: true,
      data: { jobs: [], paused: false, activeCount: 0 },
    });
    expect(await service.cancel()).toEqual({ ok: true, data: { canceled: false } });
    expect(await service.retry('nope')).toEqual({ ok: true, data: { retried: false } });

    const paused = await service.pause();
    expect(paused.ok && paused.data.paused).toBe(true);
    const resumed = await service.resume();
    expect(resumed.ok && resumed.data.paused).toBe(false);

    const cleared = await service.clearFinished();
    expect(cleared).toEqual({ ok: true, data: { jobs: [], paused: false, activeCount: 0 } });
  });

  it('publishes snapshots when pause/resume is called', async () => {
    const service = makeService();
    const snapshots: Array<{ paused: boolean }> = [];
    const unsubscribe = service.subscribeSnapshots((snapshot) => snapshots.push({ paused: snapshot.paused }));
    await service.pause();
    await service.resume();
    unsubscribe();
    await service.pause();
    expect(snapshots.map((s) => s.paused)).toEqual([true, false]);
  });

  it('rejects plans atomically when jobs are duplicate or guard-invalid', async () => {
    const service = makeService();

    // Duplicate job ids inside a single plan must not partially enqueue.
    const duplicated = ExecutionPlanSchema.parse({
      ...validPlan('dup-job'),
      jobs: [validPlan('dup-job').jobs[0], validPlan('dup-job').jobs[0]],
    });
    const dupResult = await service.enqueue({
      plan: duplicated,
      inputPaths: [path.join(tempDir, 'a.mp4')],
      outputDir: path.join(tempDir, 'out'),
    });
    expect(dupResult.ok).toBe(false);
    if (!dupResult.ok) expect(dupResult.error.code).toBe('ENQUEUE_FAILED');
    const afterDup = service.snapshot();
    expect(afterDup.ok).toBe(true);
    if (afterDup.ok) expect(afterDup.data.jobs).toHaveLength(0);

    // A plan whose second job violates the guard must not leave the first
    // job behind in the queue.
    const mixed = ExecutionPlanSchema.parse({
      ...validPlan(),
      jobs: [
        validPlan('ok-job').jobs[0],
        {
          id: 'bad-job',
          title: 'Bad',
          inputIndices: [0],
          outputFileName: 'bad.mp4',
          outputExt: 'mp4',
          // Missing {{INPUT_0}} / {{OUTPUT}} placeholders.
          argv: ['-i', 'not-a-placeholder'],
          riskLevel: 'safe',
          explanation: 'invalid',
        },
      ],
    });
    const mixedResult = await service.enqueue({
      plan: mixed,
      inputPaths: [path.join(tempDir, 'a.mp4')],
      outputDir: path.join(tempDir, 'out'),
    });
    expect(mixedResult.ok).toBe(false);
    if (!mixedResult.ok) expect(mixedResult.error.code).toBe('ENQUEUE_FAILED');
    const afterMixed = service.snapshot();
    expect(afterMixed.ok).toBe(true);
    if (afterMixed.ok) expect(afterMixed.data.jobs).toHaveLength(0);
    await service.dispose();
  });

  it('reports a structured error when binaries are missing for probe', async () => {
    configStore.update({ ffmpegPath: 'Z:\\definitely\\missing\\ffmpeg.exe', ffprobePath: 'Z:\\missing\\ffprobe.exe' });
    const service = makeService();
    // Discovery falls back to PATH on this host, so probe on a non-existent file
    // yields a per-file error entry rather than crashing.
    const result = await service.probePaths([path.join(tempDir, 'no-such-file.mp4')]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.files).toHaveLength(0);
      expect(result.data.errors).toHaveLength(1);
    }
  });

  it('expands media paths through the IPC-facing method', async () => {
    const service = makeService();
    const result = await service.expandPaths([tempDir]);
    expect(result).toEqual({ ok: true, data: { filePaths: [] } });
  });

  it('provider connectivity test reports reachable / unreachable cleanly', async () => {
    const fetchCalls: string[] = [];
    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchCalls.push(url);
      if (url.includes('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'llama3.1:8b' }, { name: 'qwen2.5:7b' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('unauthorized', { status: 401 });
    }) as typeof fetch;

    const service = makeService(fakeFetch);

    const ollama = await service.testProvider('ollama-local');
    expect(ollama.ok).toBe(true);
    if (ollama.ok) {
      expect(ollama.data.reachable).toBe(true);
      expect(ollama.data.message).toContain('200');
    }
    expect(fetchCalls.some((url) => url === 'http://127.0.0.1:11434/api/tags')).toBe(true);

    const openai = await service.testProvider('openai-default');
    expect(openai.ok).toBe(true);
    if (openai.ok) {
      expect(openai.data.reachable).toBe(false);
      expect(openai.data.message).toContain('401');
    }

    const unknown = await service.testProvider('does-not-exist');
    expect(unknown.ok).toBe(true);
    if (unknown.ok) expect(unknown.data.reachable).toBe(false);

    const models = await service.listOllamaModels();
    expect(models).toEqual({ ok: true, data: { models: ['llama3.1:8b', 'qwen2.5:7b'] } });
  });

  it('listOllamaModels reports OLLAMA_UNAVAILABLE when the request fails', async () => {
    const failingFetch: typeof fetch = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as typeof fetch;
    const service = makeService(failingFetch);
    const result = await service.listOllamaModels();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('OLLAMA_UNAVAILABLE');
  });

  it('passes decrypted API keys into provider clients for non-ollama providers only in main', async () => {
    secretStore.setApiKey('openai-default', 'sk-openai-test-key-1111');
    const seenHeaders: Array<Record<string, string>> = [];
    const fakeFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const service = makeService(fakeFetch);
    await service.testProvider('openai-default');
    expect(seenHeaders.some((headers) => headers['authorization'] === 'Bearer sk-openai-test-key-1111')).toBe(true);
  });

  it('dispose() is idempotent and clears listeners', async () => {
    const service = makeService();
    const events: unknown[] = [];
    service.subscribeQueueEvents((event) => events.push(event));
    await service.dispose();
    await service.dispose();
    expect(events).toEqual([]);
    // Enqueue after dispose is rejected cleanly.
    const after = await service.enqueue({ plan: validPlan(), inputPaths: [path.join(tempDir, 'a.mp4')] });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.error.code).toBe('QUEUE_DISPOSED');
  });

  it('archives finished jobs and keeps pause intent across an idle settings rebind', async () => {    const service = makeService();
    const firstEnqueue = await service.enqueue({
      plan: validPlan('archive-job-1'),
      inputPaths: [path.join(tempDir, 'missing-input.mp4')],
      outputDir: path.join(tempDir, 'out-1'),
      autoRepair: false,
    });
    expect(firstEnqueue.ok).toBe(true);

    // Wait for the job to settle (ffmpeg fails fast on a missing input file).
    const deadline = Date.now() + 15_000;
    let state = '';
    while (Date.now() < deadline) {
      const snap = service.snapshot();
      const jobs = snap.ok ? snap.data.jobs : [];
      const record = jobs.find((job) => job.id === 'archive-job-1');
      state = record?.state ?? '';
      if (state === 'failed' || state === 'succeeded' || state === 'canceled') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(['failed', 'succeeded', 'canceled']).toContain(state);

    // Pause intent should survive a rebind triggered by changed settings.
    await service.pause();
    configStore.update({ conflictPolicy: 'skip' });
    const secondEnqueue = await service.enqueue({
      plan: validPlan('archive-job-2'),
      inputPaths: [path.join(tempDir, 'missing-input-2.mp4')],
      outputDir: path.join(tempDir, 'out-2'),
      autoRepair: false,
    });
    expect(secondEnqueue.ok).toBe(true);

    const snapshot = service.snapshot();
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      // Both the archived first job and the newly queued job are visible.
      expect(snapshot.data.jobs.map((job) => job.id)).toEqual(['archive-job-1', 'archive-job-2']);
      expect(snapshot.data.paused).toBe(true);
      expect(snapshot.data.jobs.find((job) => job.id === 'archive-job-2')?.state).toBe('queued');
    }

    await service.cancel('archive-job-2');
    await service.resume();
    const cleared = await service.clearFinished();
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect(cleared.data.jobs).toHaveLength(0);
    await service.dispose();
  });
});

describe('QueueService managed FFmpeg download', () => {
  it('returns DOWNLOAD_FAILED when the downloader fails and exposes cancel when idle', async () => {
    const managedBinDir = path.join(tempDir, 'bin-dl');
    const service = new QueueService({
      configStore,
      secretStore,
      presetStore,
      managedBinDir,
      downloadFfmpegImpl: (async () => {
        throw new Error('network unreachable');
      }) as never,
    });
    expect(service.isDownloadingFfmpeg()).toBe(false);
    expect(service.cancelDownload()).toEqual({ ok: true, data: { canceled: false } });

    const failed = await service.downloadFfmpeg({});
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('DOWNLOAD_FAILED');
      expect(failed.error.message).toContain('network unreachable');
    }
    expect(service.isDownloadingFfmpeg()).toBe(false);
    await service.dispose();
  });

  it('reports DOWNLOAD_IN_PROGRESS while a download is active and cancels it cleanly', async () => {
    const managedBinDir = path.join(tempDir, 'bin-cancel');
    let started: () => void = () => {};
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const service = new QueueService({
      configStore,
      secretStore,
      presetStore,
      managedBinDir,
      downloadFfmpegImpl: (async (downloadOptions: { signal?: AbortSignal }) => {
        started();
        await new Promise<void>((_resolve, reject) => {
          downloadOptions.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('canceled'), { name: 'AbortError' }));
          });
        });
        throw new Error('unreachable');
      }) as never,
    });

    const first = service.downloadFfmpeg({});
    await startedPromise;
    expect(service.isDownloadingFfmpeg()).toBe(true);

    const concurrent = await service.downloadFfmpeg({});
    expect(concurrent.ok).toBe(false);
    if (!concurrent.ok) expect(concurrent.error.code).toBe('DOWNLOAD_IN_PROGRESS');

    const cancel = service.cancelDownload();
    expect(cancel).toEqual({ ok: true, data: { canceled: true } });

    const canceled = await first;
    expect(canceled.ok).toBe(false);
    if (!canceled.ok) expect(canceled.error.code).toBe('DOWNLOAD_CANCELED');
    expect(service.isDownloadingFfmpeg()).toBe(false);
    await service.dispose();
  });
});
