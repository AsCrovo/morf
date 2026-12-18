import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  discoverBinaries,
  detectHardwareCapabilities,
  JobQueue,
  probeMedia,
  runFfmpegProcess,
  verifyOutputMedia,
} from '../src/index.js';
import type { JobSpec, MediaProbeSummary, QueueEvent, RepairProposal } from '../src/index.js';
import type { GenerateStructuredRequest, LLMClient } from '../src/planner/providers.js';

const execFileAsync = promisify(execFile);

let ffmpegPath = '';
let ffprobePath = '';
let tmpDir = '';
let sampleVideo = '';
let sampleImage = '';
let sampleAudioTone = '';

async function runFfmpeg(args: string[], timeoutMs = 60_000): Promise<void> {
  await execFileAsync(ffmpegPath, args, {
    shell: false,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function synthesizeFixtures(): Promise<void> {
  sampleVideo = path.join(tmpDir, 'sample.mp4');
  // 2-second 320x240@30 testsrc2 video plus 440Hz sine audio tone.
  await runFfmpeg([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x240:rate=30:duration=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    sampleVideo,
  ]);

  sampleImage = path.join(tmpDir, 'still.png');
  await runFfmpeg([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=64x48:d=0.04',
    '-frames:v',
    '1',
    sampleImage,
  ]);

  sampleAudioTone = path.join(tmpDir, 'tone.wav');
  await runFfmpeg([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:duration=1',
    sampleAudioTone,
  ]);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForState(
  queue: JobQueue,
  jobId: string,
  states: string[],
  timeoutMs = 25_000,
): Promise<QueueEvent[]> {
  const seen: QueueEvent[] = [];
  return new Promise<QueueEvent[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timed out waiting for job ${jobId} to reach ${states.join('/')}; saw ${seen.map((e) => e.state).join(' -> ')}`));
    }, timeoutMs);
    const unsubscribe = queue.onEvent((event) => {
      seen.push(event);
      if (event.jobId === jobId && event.type === 'state' && event.state && states.includes(event.state)) {
        clearTimeout(timer);
        unsubscribe();
        resolve(seen);
      }
    });
  });
}

beforeAll(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'morf-integration-'));
  const discovered = await discoverBinaries();
  if (!discovered.ffmpeg || !discovered.ffprobe) {
    throw new Error('FFmpeg / FFprobe not available on this host.');
  }
  ffmpegPath = discovered.ffmpeg.path;
  ffprobePath = discovered.ffprobe.path;
  await synthesizeFixtures();
}, 120_000);

afterAll(async () => {
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

describe('binary discovery', () => {
  it('discovers ffmpeg and ffprobe with parsed versions', async () => {
    const discovered = await discoverBinaries();
    expect(discovered.ffmpeg).not.toBeNull();
    expect(discovered.ffprobe).not.toBeNull();
    expect(discovered.ffmpeg?.path.length).toBeGreaterThan(0);
    expect(discovered.ffmpeg?.version).toMatch(/^\d+\.\d+/);
    expect(discovered.ffprobe?.version).toMatch(/^\d+\.\d+/);
    // Explicit paths resolve with `source: 'explicit'`.
    const explicit = await discoverBinaries({ ffmpegPath, ffprobePath });
    expect(explicit.ffmpeg?.source).toBe('explicit');
    expect(explicit.ffprobe?.source).toBe('explicit');
  });
});

describe('real media probing', () => {
  it('probes the synthesized video with accurate dimensions, codec, and duration', async () => {
    const summary = await probeMedia(ffprobePath, sampleVideo);
    expect(summary.videoStreams).toHaveLength(1);
    const video = summary.videoStreams[0];
    expect(video).toMatchObject({
      codec: 'h264',
      width: 320,
      height: 240,
      pixFmt: 'yuv420p',
      bitDepth: 8,
      isHdr: false,
    });
    expect(video?.fps).toBeCloseTo(30, 1);
    expect(summary.durationSec).not.toBeNull();
    expect(summary.durationSec ?? 0).toBeGreaterThan(1.8);
    expect(summary.durationSec ?? 0).toBeLessThan(2.3);

    expect(summary.audioStreams).toHaveLength(1);
    expect(summary.audioStreams[0]?.codec).toBe('aac');
    expect(summary.audioStreams[0]?.channels).toBe(1);
    expect(summary.audioStreams[0]?.sampleRate).toBe(44100);
    expect(summary.sizeBytes).toBeGreaterThan(0);
  });

  it('probes a single image with durationSec: null', async () => {
    const summary = await probeMedia(ffprobePath, sampleImage);
    expect(summary.videoStreams).toHaveLength(1);
    expect(summary.videoStreams[0]).toMatchObject({ codec: 'png', width: 64, height: 48 });
    expect(summary.durationSec).toBeNull();
  });

  it('probes an audio-only file', async () => {
    const summary = await probeMedia(ffprobePath, sampleAudioTone);
    expect(summary.videoStreams).toHaveLength(0);
    expect(summary.audioStreams).toHaveLength(1);
    expect(summary.audioStreams[0]?.codec).toBe('pcm_s16le');
    expect(summary.durationSec ?? 0).toBeGreaterThan(0.8);
  });
});

describe('hardware capability detection', () => {
  it('smoke-tests hardware encoders and reports verified working encoders on this host', async () => {
    const report = await detectHardwareCapabilities(ffmpegPath, { timeoutMs: 5_000 });
    expect(report.probedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(report.testedEncoders.length).toBeGreaterThan(0);
    // Every tested encoder must have a boolean availability and latency.
    for (const encoder of report.testedEncoders) {
      expect(typeof encoder.available).toBe('boolean');
      expect(encoder.probeLatencyMs).toBeGreaterThanOrEqual(0);
      if (!encoder.available) expect(typeof encoder.error).toBe('string');
    }
    // On this AMD Radeon RX 7900 XT machine, h264_amf / hevc_amf / av1_amf are
    // listed by `ffmpeg -encoders` and must pass the real 1-frame smoke test.
    const workingNames = report.workingEncoders.map((encoder) => encoder.encoder);
    expect(report.testedEncoders.map((e) => e.encoder)).toEqual(
      expect.arrayContaining(['h264_amf', 'hevc_amf', 'av1_amf']),
    );
    expect(workingNames).toEqual(expect.arrayContaining(['h264_amf', 'hevc_amf', 'av1_amf']));
    expect(report.preferredH264Encoder).toBe('h264_amf');
    expect(report.preferredHevcEncoder).toBe('hevc_amf');
    expect(['libx264', 'libx265']).not.toContain(report.preferredH264Encoder);
  }, 30_000);
});

describe('real JobQueue execution', () => {
  async function makeQueue(options: { repairClient?: LLMClient; maxRepairAttempts?: number } = {}): Promise<{
    queue: JobQueue;
    events: QueueEvent[];
  }> {
    const queue = new JobQueue({
      ffmpegPath,
      ffprobePath,
      concurrency: 1,
      killGraceMs: 1_500,
      ...(options.repairClient ? { repairClient: options.repairClient } : {}),
      ...(options.maxRepairAttempts !== undefined ? { maxRepairAttempts: options.maxRepairAttempts } : {}),
    });
    const events: QueueEvent[] = [];
    queue.onEvent((event) => events.push(event));
    return { queue, events };
  }

  function transcodeJob(id: string, outputFileName: string, encoder: string): JobSpec {
    return {
      id,
      title: `Transcode with ${encoder}`,
      inputIndices: [0],
      outputFileName,
      outputExt: 'mp4',
      argv: [
        '-i',
        '{{INPUT_0}}',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-c:v',
        encoder,
        '-crf',
        '23',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        '{{OUTPUT}}',
      ],
      riskLevel: 'reencode',
      explanation: 'Integration test transcode.',
    };
  }

  it('transcodes with libx264, emits progress percentages, and verifies output', async () => {
    const { queue, events } = await makeQueue();
    const outputDir = path.join(tmpDir, 'out-libx264');
    const job = transcodeJob('it-libx264', 'libx264_out.mp4', 'libx264');
    const done = waitForState(queue, job.id, ['succeeded', 'failed']);
    queue.enqueue({ job, inputPaths: [sampleVideo], outputDir });
    const seen = await done;

    const record = queue.getJob(job.id);
    expect(record?.state).toBe('succeeded');
    expect(record?.error).toBeNull();

    const progressEvents = seen.filter((e) => e.type === 'progress' && e.progress);
    expect(progressEvents.length).toBeGreaterThan(0);
    const percents = progressEvents
      .map((e) => e.progress?.percent)
      .filter((p): p is number => typeof p === 'number');
    expect(percents.length).toBeGreaterThan(0);
    expect(Math.max(...percents)).toBeGreaterThan(0);
    expect(Math.min(...percents)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...percents)).toBeLessThanOrEqual(100);

    const verificationEvents = seen.filter((e) => e.type === 'verification');
    expect(verificationEvents).toHaveLength(1);

    const outputPath = record?.outputPath;
    expect(outputPath).toBeTruthy();
    const verified = await verifyOutputMedia(ffprobePath, outputPath!);
    expect(verified.valid).toBe(true);
    expect(verified.summary?.videoStreams).toBe(1);
    expect(verified.summary?.audioStreams).toBe(1);
    expect(verified.probe?.videoStreams[0]).toMatchObject({ width: 320, height: 240, codec: 'h264' });
    expect(verified.summary?.durationSec ?? 0).toBeGreaterThan(1.8);

    queue.dispose();
  }, 60_000);

  it('transcodes with the detected hardware encoder (h264_amf) using AMF-safe flags', async () => {
    const hardware = await detectHardwareCapabilities(ffmpegPath, { timeoutMs: 5_000 });
    expect(hardware.workingEncoders.length).toBeGreaterThan(0);
    const encoder = hardware.preferredH264Encoder;
    expect(encoder).toBe('h264_amf');

    const { queue } = await makeQueue();
    const outputDir = path.join(tmpDir, 'out-hw');
    const job: JobSpec = {
      id: 'it-hw-amf',
      title: 'Hardware AMF transcode',
      inputIndices: [0],
      outputFileName: 'hw_out.mp4',
      outputExt: 'mp4',
      argv: [
        '-i',
        '{{INPUT_0}}',
        '-c:v',
        encoder,
        '-rc',
        'cqp',
        '-qp_i',
        '23',
        '-qp_p',
        '23',
        '-quality',
        'balanced',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        '{{OUTPUT}}',
      ],
      riskLevel: 'reencode',
      explanation: 'Hardware transcode test.',
    };
    const done = waitForState(queue, job.id, ['succeeded', 'failed']);
    queue.enqueue({ job, inputPaths: [sampleVideo], outputDir });
    await done;

    const record = queue.getJob(job.id);
    expect(record?.state).toBe('succeeded');
    const verified = await verifyOutputMedia(ffprobePath, record!.outputPath!);
    expect(verified.valid).toBe(true);
    expect(verified.summary?.videoStreams).toBe(1);

    queue.dispose();
  }, 60_000);

  it('auto-repairs a real FFmpeg failure on attempt 1 and verifies the repaired output', async () => {
    let repairCalls = 0;
    const repairClient: LLMClient = {
      async generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<T> {
        repairCalls += 1;
        const userText = request.messages.map((m) => m.content).join('\n');
        expect(userText).toContain('not_a_real_encoder');
        const proposal: RepairProposal = {
          diagnosis: 'Unknown encoder "not_a_real_encoder".',
          fixedArgv: [
            '-i',
            '{{INPUT_0}}',
            '-map',
            '0:v:0',
            '-map',
            '0:a:0',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '{{OUTPUT}}',
          ],
          fallbackToSoftware: true,
          explanation: 'Switched to libx264 after the unknown encoder error.',
        };
        return proposal as unknown as T;
      },
    };

    const { queue, events } = await makeQueue({ repairClient, maxRepairAttempts: 2 });
    const outputDir = path.join(tmpDir, 'out-repair');
    const brokenJob: JobSpec = {
      id: 'it-repair',
      title: 'Broken encoder job',
      inputIndices: [0],
      outputFileName: 'repaired.mp4',
      outputExt: 'mp4',
      argv: [
        '-i',
        '{{INPUT_0}}',
        '-c:v',
        'not_a_real_encoder',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '{{OUTPUT}}',
      ],
      riskLevel: 'reencode',
      explanation: 'Intentionally broken encoder to exercise auto-repair.',
    };

    const done = waitForState(queue, brokenJob.id, ['succeeded', 'failed']);
    queue.enqueue({ job: brokenJob, inputPaths: [sampleVideo], outputDir });
    await done;

    const record = queue.getJob(brokenJob.id);
    expect(record?.state).toBe('succeeded');
    expect(record?.repairAttempts).toBe(1);
    expect(repairCalls).toBe(1);

    const states = events.filter((e) => e.type === 'state' && e.jobId === brokenJob.id).map((e) => e.state);
    expect(states).toContain('repairing');
    expect(states).toContain('verifying');
    expect(states[states.length - 1]).toBe('succeeded');

    const verified = await verifyOutputMedia(ffprobePath, record!.outputPath!);
    expect(verified.valid).toBe(true);
    expect(verified.summary?.videoStreams).toBe(1);
    expect(verified.probe?.videoStreams[0]).toMatchObject({ width: 320, height: 240, codec: 'h264' });
    const outputStat = await stat(record!.outputPath!);
    expect(outputStat.size).toBeGreaterThan(0);

    queue.dispose();
  }, 90_000);

  it('cancels a running job, marks it canceled, and leaves no orphan ffmpeg process alive', async () => {
    const { queue, events } = await makeQueue();
    const outputDir = path.join(tmpDir, 'out-cancel');
    // Slow transcode: 2 seconds of 320x240 replayed at real time (-re) and
    // encoded with veryslow so the job stays alive long enough to cancel.
    const slowJob: JobSpec = {
      id: 'it-cancel',
      title: 'Slow transcode to cancel',
      inputIndices: [0],
      outputFileName: 'canceled.mp4',
      outputExt: 'mp4',
      argv: [
        '-re',
        '-i',
        '{{INPUT_0}}',
        '-c:v',
        'libx264',
        '-preset',
        'veryslow',
        '-crf',
        '18',
        '-c:a',
        'aac',
        '{{OUTPUT}}',
      ],
      riskLevel: 'reencode',
      explanation: 'Slow job for cancellation testing.',
    };

    const canceled = new Promise<QueueEvent[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for cancel completion.')), 30_000);
      const unsubscribe = queue.onEvent((event) => {
        if (event.jobId !== slowJob.id) return;
        if (event.type === 'state' && event.state === 'canceled') {
          clearTimeout(timer);
          unsubscribe();
          resolve(events);
        }
      });
    });

    let observedPid: number | null = null;
    let progressed = false;
    const runningWithProgress = new Promise<void>((resolve) => {
      let sawRunning = false;
      queue.onEvent((event) => {
        if (event.jobId !== slowJob.id) return;
        if (event.type === 'state' && event.state === 'running') {
          sawRunning = true;
          const pid = queue.getJob(slowJob.id)?.pid;
          if (typeof pid === 'number') observedPid = pid;
        }
        if (event.type === 'progress' && event.progress) {
          progressed = true;
          const pid = queue.getJob(slowJob.id)?.pid;
          if (typeof pid === 'number') observedPid = pid;
          if (sawRunning && observedPid !== null) resolve();
        }
      });
    });

    queue.enqueue({ job: slowJob, inputPaths: [sampleVideo], outputDir });

    // Wait until the job is running with a live PID and has emitted progress.
    await Promise.race([
      runningWithProgress,
      new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
    ]);
    if (observedPid === null) {
      const jobRecord = queue.getJob(slowJob.id);
      if (jobRecord?.state === 'running' && typeof jobRecord.pid === 'number') observedPid = jobRecord.pid;
    }
    expect(observedPid).not.toBeNull();
    queue.cancelJob(slowJob.id);
    const finalEvents = await canceled;

    const finalRecord = queue.getJob(slowJob.id);
    expect(finalRecord?.state).toBe('canceled');
    expect(finalEvents.some((e) => e.type === 'state' && e.state === 'canceled')).toBe(true);
    expect(finalRecord?.pid).toBeNull();

    // Give Windows a moment to reap the force-killed process tree.
    let alive = true;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      alive = isProcessAlive(observedPid!);
      if (!alive) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (process.platform === 'win32' && alive) {
      // `process.kill(pid, 0)` on Windows can report true for a process whose
      // handle is still closing; confirm via tasklist instead.
      let listed = true;
      try {
        const { stdout } = await execFileAsync('tasklist', ['/FI', `PID eq ${observedPid}`, '/NH', '/FO', 'CSV'], {
          shell: false,
          windowsHide: true,
          timeout: 5_000,
        });
        listed = stdout.includes(String(observedPid));
      } catch {
        listed = false;
      }
      expect(listed).toBe(false);
    } else {
      expect(alive).toBe(false);
    }
    expect(progressed).toBe(true);

    queue.dispose();
  }, 60_000);
});

describe('direct runFfmpegProcess', () => {
  it('returns exit 0 and a bounded stderr tail', async () => {
    const out = path.join(tmpDir, 'direct-out.mp4');
    const handle = runFfmpegProcess(
      ffmpegPath,
      ['-i', sampleAudioTone, '-c:a', 'aac', out],
      { durationSec: 1 },
    );
    const result = await handle.done;
    expect(result.exitCode).toBe(0);
    expect(result.canceled).toBe(false);
    expect(Array.isArray(result.stderrTail)).toBe(true);
    expect(result.stderrTail.length).toBeLessThanOrEqual(2_000);
    const verified = await verifyOutputMedia(ffprobePath, out);
    expect(verified.valid).toBe(true);
    expect(verified.summary?.audioStreams).toBe(1);
  }, 30_000);
});
