import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { cleanStderr, proposeRepair } from '../src/repair/index.js';
import type { GenerateStructuredRequest, LLMClient } from '../src/planner/providers.js';
import { JobQueue } from '../src/runner/queue.js';
import type {
  HardwareCapabilityReport,
  JobSpec,
  MediaProbeSummary,
  QueueEvent,
  RepairProposal,
} from '../src/schema/index.js';
import { RepairProposalSchema } from '../src/schema/index.js';

const hardware: HardwareCapabilityReport = {
  probedAt: '2026-01-01T00:00:00.000Z',
  workingEncoders: [{ encoder: 'h264_amf', vendor: 'amd', codec: 'h264', available: true, probeLatencyMs: 100 }],
  testedEncoders: [{ encoder: 'h264_amf', vendor: 'amd', codec: 'h264', available: true, probeLatencyMs: 100 }],
  preferredH264Encoder: 'h264_amf',
  preferredHevcEncoder: 'libx265',
};

const inputSummary: MediaProbeSummary = {
  path: 'in.mp4',
  fileName: 'in.mp4',
  ext: 'mp4',
  sizeBytes: 1000,
  formatName: 'mp4',
  durationSec: 2,
  bitRate: 500_000,
  videoStreams: [{ index: 0, codec: 'h264', width: 320, height: 240, fps: 30, pixFmt: 'yuv420p', bitDepth: 8, isHdr: false }],
  audioStreams: [],
  subtitleStreams: [],
};

const JOB: JobSpec = {
  id: 'repair-job',
  title: 'Transcode clip',
  inputIndices: [0],
  outputFileName: 'out.mp4',
  outputExt: 'mp4',
  argv: ['-i', '{{INPUT_0}}', '-c:v', 'libx264', '{{OUTPUT}}'],
  riskLevel: 'reencode',
  explanation: 'test',
};

describe('cleanStderr', () => {
  it('strips banner, configuration, and progress noise', () => {
    const raw = [
      'ffmpeg version 7.1 Copyright (c) 2000-2024 the FFmpeg developers',
      '  built with gcc 14.2.0',
      '  configuration: --enable-gpl --enable-libx264',
      '  libavutil      59. 39.100 / 59. 39.100',
      'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from \'in.mp4\':',
      '  Metadata:',
      '    major_brand     : isom',
      '  Stream #0:0(und): Video: h264 (avc1 / 0x31637661), yuv420p',
      'Stream mapping:',
      '  Stream #0:0 -> #0:0 (h264 (native) -> h264 (libx264))',
      'Press [q] to stop, [?] for help',
      'frame=   30 fps=0.0 q=28.0 size= 12kB time=00:00:01.00 bitrate= 98.3kbits/s speed=2.0x',
      'size=      12kB time=00:00:01.00 bitrate=  98.3kbits/s speed=2.0x',
      'video:10kB audio:0kB subtitle:0kB other streams:0kB global headers:0kB muxing overhead: 1.2%',
      'Error: unknown encoder \'not_a_codec\'',
      'No such filter: \'nonsense\'',
    ].join('\n');
    const cleaned = cleanStderr(raw);
    expect(cleaned).toContain("Error: unknown encoder 'not_a_codec'");
    expect(cleaned).toContain("No such filter: 'nonsense'");
    expect(cleaned).not.toContain('ffmpeg version');
    expect(cleaned).not.toContain('configuration:');
    expect(cleaned).not.toContain('Press [q] to stop');
    expect(cleaned).not.toContain('frame=');
    expect(cleaned).not.toContain('video:10kB');
    expect(cleaned.split('\n')).toHaveLength(2);
  });

  it('caps output at 40 meaningful lines (last lines retained)', () => {
    const lines: string[] = [];
    for (let i = 0; i < 100; i += 1) lines.push(`[error] problem line ${i}`);
    lines.push('FINAL: encoder failed hard');

    const cleanedDefault = cleanStderr(lines.join('\n'));
    const defaultLines = cleanedDefault.split('\n');
    expect(defaultLines).toHaveLength(40);
    expect(defaultLines[defaultLines.length - 1]).toBe('FINAL: encoder failed hard');
    expect(defaultLines[0]).toBe('[error] problem line 61');

    const cleanedCustom = cleanStderr(lines.join('\n'), 5);
    expect(cleanedCustom.split('\n')).toEqual([
      '[error] problem line 96',
      '[error] problem line 97',
      '[error] problem line 98',
      '[error] problem line 99',
      'FINAL: encoder failed hard',
    ]);
  });

  it('returns an empty string for empty input', () => {
    expect(cleanStderr('')).toBe('');
    expect(cleanStderr('ffmpeg version 7.1\n')).toBe('');
  });
});

describe('proposeRepair', () => {
  it('validates proposal schema and passes clean stderr context to the client', async () => {
    let captured: GenerateStructuredRequest<unknown> | null = null;
    const client: LLMClient = {
      async generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<T> {
        captured = request as GenerateStructuredRequest<unknown>;
        return {
          diagnosis: 'Unknown encoder "not_a_codec".',
          fixedArgv: ['-i', '{{INPUT_0}}', '-c:v', 'libx264', '{{OUTPUT}}'],
          fallbackToSoftware: true,
          explanation: 'Switched to libx264.',
        } satisfies RepairProposal as unknown as T;
      },
    };
    const proposal = await proposeRepair(client, {
      job: JOB,
      resolvedArgv: ['-i', 'C:\\in.mp4', '-c:v', 'not_a_codec', 'C:\\out.mp4'],
      rawStderr: 'ffmpeg version 7.1\r\nUnknown encoder not_a_codec\r\nframe= 10\r\n',
      inputs: [inputSummary],
      hardware,
    });
    expect(RepairProposalSchema.parse(proposal)).toEqual(proposal);
    expect(proposal.fixedArgv).toContain('libx264');
    const request = captured as GenerateStructuredRequest<unknown> | null;
    expect(request).not.toBeNull();
    const userMessage = request?.messages.find((m) => m.role === 'user')?.content ?? '';
    expect(userMessage).toContain('Unknown encoder not_a_codec');
    expect(userMessage).not.toContain('ffmpeg version');
    expect(userMessage).toContain('h264_amf');
  });

  it('rejects a malformed proposal via Zod', async () => {
    const client: LLMClient = {
      async generateStructured<T>(): Promise<T> {
        return { diagnosis: 'x', fixedArgv: 'not-an-array', fallbackToSoftware: true, explanation: 'y' } as unknown as T;
      },
    };
    await expect(
      proposeRepair(client, {
        job: JOB,
        resolvedArgv: ['-i', 'in.mp4', '-c:v', 'bad', 'out.mp4'],
        rawStderr: 'error',
        inputs: [inputSummary],
        hardware,
      }),
    ).rejects.toThrow();
  });
});

describe('JobQueue auto-repair capping', () => {
  let tmpDir = '';
  let sourceFile = '';

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'morf-queue-test-'));
    sourceFile = path.join(tmpDir, 'source.txt');
    await writeFile(sourceFile, 'not real media');
  });

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function waitingQueue(options: { maxRepairAttempts?: number; withRepair: boolean }): {
    queue: JobQueue;
    events: QueueEvent[];
    repairCalls: () => number;
  } {
    let repairCalls = 0;
    const repairClient: LLMClient | undefined = options.withRepair
      ? {
          async generateStructured<T>(): Promise<T> {
            repairCalls += 1;
            return {
              diagnosis: 'still broken',
              fixedArgv: ['-i', '{{INPUT_0}}', '-c:v', 'also_bad', '{{OUTPUT}}'],
              fallbackToSoftware: false,
              explanation: 'attempted fix',
            } as unknown as T;
          },
        }
      : undefined;

    const queue = new JobQueue({
      ffmpegPath: '-define:AVOID_SPAWN-',
      ffprobePath: 'nonexistent-ffprobe',
      concurrency: 1,
      maxRepairAttempts: options.maxRepairAttempts ?? 2,
      ...(repairClient ? { repairClient } : {}),
      killGraceMs: 50,
    });
    // Replace internal executor with a failing stub so no real process spawns.
    (queue as unknown as { executeOnce: () => Promise<{ exitCode: number; stderr: string; canceled: boolean }> }).executeOnce =
      async () => ({ exitCode: 1, stderr: 'Unknown encoder blah', canceled: false });

    const events: QueueEvent[] = [];
    queue.onEvent((event) => events.push(event));
    return { queue, events, repairCalls: () => repairCalls };
  }

  it('caps auto-repair at maxRepairAttempts = 2 and then fails', async () => {
    const { queue, events, repairCalls } = waitingQueue({ withRepair: true, maxRepairAttempts: 2 });

    const done = new Promise<void>((resolve) => {
      queue.onEvent((event) => {
        if (event.jobId === 'repair-job' && event.type === 'state' && event.state === 'failed') resolve();
      });
    });

    queue.enqueue({ job: JOB, inputPaths: [sourceFile], outputDir: tmpDir });
    await done;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const record = queue.getJob('repair-job');
    expect(record?.state).toBe('failed');
    expect(record?.repairAttempts).toBe(2);
    expect(repairCalls()).toBe(2);

    const states = events.filter((e) => e.type === 'state').map((e) => e.state);
    expect(states).toEqual(['queued', 'running', 'repairing', 'running', 'repairing', 'running', 'failed']);

    const repairEvents = events.filter((e) => e.type === 'repair');
    expect(repairEvents.map((e) => e.attempt)).toEqual([1, 2]);

    queue.dispose();
  });

  it('does not attempt repair when no repair client is provided', async () => {
    const { queue, events, repairCalls } = waitingQueue({ withRepair: false });

    const done = new Promise<void>((resolve) => {
      queue.onEvent((event) => {
        if (event.jobId === 'repair-job' && event.type === 'state' && event.state === 'failed') resolve();
      });
    });

    queue.enqueue({ job: JOB, inputPaths: [sourceFile], outputDir: tmpDir });
    await done;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(repairCalls()).toBe(0);
    const record = queue.getJob('repair-job');
    expect(record?.state).toBe('failed');
    expect(record?.repairAttempts).toBe(0);
    expect(events.some((e) => e.type === 'repair')).toBe(false);

    queue.dispose();
  });
});
