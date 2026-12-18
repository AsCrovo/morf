import { EventEmitter } from 'node:events';
import path from 'node:path';

import { validateAndResolveJob, validateJobSpec } from '../guard/index.js';
import type { GuardedJob } from '../guard/index.js';
import type { LLMClient } from '../planner/providers.js';
import { probeMedia } from '../probe/media.js';
import { cleanStderr, proposeRepair } from '../repair/index.js';
import type {
  ConflictPolicy,
  HardwareCapabilityReport,
  JobSpec,
  MediaProbeSummary,
  QueueEvent,
  QueueJobState,
  VerificationSummary,
} from '../schema/index.js';
import { QueueEventSchema } from '../schema/index.js';
import type { ProgressSample } from './progress.js';
import type { FfmpegRunnerHandle } from './process.js';
import { runFfmpegProcess } from './process.js';
import { verifyOutputMedia } from './verify.js';

export interface QueuedJobInput {
  /** The JobSpec to run. Output name / conflict policy resolved via guard. */
  job: JobSpec;
  /** Absolute paths to the source inputs referenced by job.inputIndices. */
  inputPaths: string[];
  /** Directory where the output file will be written. */
  outputDir: string;
  /** Optional probe summaries for repair context (probed on demand if omitted). */
  inputSummaries?: MediaProbeSummary[];
}

export interface JobQueueOptions {
  ffmpegPath: string;
  ffprobePath: string;
  /** Concurrency 1..4, default 1. */
  concurrency?: number;
  conflictPolicy?: ConflictPolicy;
  allowNetworkProtocols?: boolean;
  /** Optional repair client; enables automatic repair on failure. */
  repairClient?: LLMClient;
  /** Max repair attempts per job, default 2. */
  maxRepairAttempts?: number;
  /** Hardware capability report passed into repair context. */
  hardware?: HardwareCapabilityReport;
  /** Milliseconds to wait after 'q' before force-kill. Default 2000. */
  killGraceMs?: number;
}

export interface QueueJobRecord {
  id: string;
  job: JobSpec;
  inputPaths: string[];
  outputDir: string;
  inputSummaries: MediaProbeSummary[];
  state: QueueJobState;
  outputPath: string | null;
  attempts: number;
  repairAttempts: number;
  progress: ProgressSample | null;
  stderrTail: string[];
  verification: VerificationSummary | null;
  error: string | null;
  skipped: boolean;
  /** PID of the currently running ffmpeg process, if any. */
  pid: number | null;
}

export type QueueEventName = 'event';

const DEFAULT_HARDWARE: HardwareCapabilityReport = {
  probedAt: new Date(0).toISOString(),
  workingEncoders: [],
  testedEncoders: [],
  preferredH264Encoder: 'libx264',
  preferredHevcEncoder: 'libx265',
};

export class JobQueue extends EventEmitter {
  private readonly options: {
    ffmpegPath: string;
    ffprobePath: string;
    concurrency: number;
    conflictPolicy: ConflictPolicy | undefined;
    allowNetworkProtocols: boolean | undefined;
    repairClient: LLMClient | undefined;
    maxRepairAttempts: number;
    hardware: HardwareCapabilityReport | undefined;
    killGraceMs: number | undefined;
  };
  private readonly records = new Map<string, QueueJobRecord>();
  private readonly order: string[] = [];
  private active = 0;
  private paused = false;
  private disposed = false;
  private readonly runners = new Map<string, FfmpegRunnerHandle>();
  private readonly cancelRequested = new Set<string>();

  constructor(options: JobQueueOptions) {
    super();
    const concurrency = Math.min(4, Math.max(1, Math.floor(options.concurrency ?? 1)));
    this.options = {
      ffmpegPath: options.ffmpegPath,
      ffprobePath: options.ffprobePath,
      concurrency,
      conflictPolicy: options.conflictPolicy,
      allowNetworkProtocols: options.allowNetworkProtocols,
      repairClient: options.repairClient,
      maxRepairAttempts: Math.max(0, Math.floor(options.maxRepairAttempts ?? 2)),
      hardware: options.hardware,
      killGraceMs: options.killGraceMs,
    };
  }

  get concurrency(): number {
    return this.options.concurrency;
  }

  private guardOptions(): { conflictPolicy?: ConflictPolicy; allowNetworkProtocols?: boolean } {
    const options: { conflictPolicy?: ConflictPolicy; allowNetworkProtocols?: boolean } = {};
    if (this.options.conflictPolicy !== undefined) options.conflictPolicy = this.options.conflictPolicy;
    if (this.options.allowNetworkProtocols !== undefined) {
      options.allowNetworkProtocols = this.options.allowNetworkProtocols;
    }
    return options;
  }

  get pausedState(): boolean {
    return this.paused;
  }

  list(): QueueJobRecord[] {
    return this.order.map((id) => this.records.get(id)).filter((r): r is QueueJobRecord => r !== undefined);
  }

  getJob(jobId: string): QueueJobRecord | undefined {
    return this.records.get(jobId);
  }

  onEvent(listener: (event: QueueEvent) => void): () => void {
    this.on('event', listener);
    return () => this.off('event', listener);
  }

  private emitEvent(partial: Omit<QueueEvent, 'timestamp'> & { timestamp?: string }): void {
    const event: QueueEvent = QueueEventSchema.parse({
      ...partial,
      timestamp: partial.timestamp ?? new Date().toISOString(),
    });
    this.emit('event', event);
  }

  private transition(record: QueueJobRecord, next: QueueJobState): void {
    const previous = record.state;
    if (previous === next) return;
    record.state = next;
    this.emitEvent({
      type: 'state',
      jobId: record.id,
      previousState: previous,
      state: next,
    });
  }

  enqueue(input: QueuedJobInput): QueueJobRecord {
    if (this.disposed) throw new Error('JobQueue has been disposed.');
    if (!input.job || typeof input.job.id !== 'string' || input.job.id.length === 0) {
      throw new Error('JobSpec must have a non-empty id.');
    }
    if (this.records.has(input.job.id)) {
      throw new Error(`Job id "${input.job.id}" is already enqueued.`);
    }
    // Eagerly validate the job structure; deeper path resolution happens at run time.
    validateJobSpec(input.job, input.inputPaths, this.guardOptions());

    const record: QueueJobRecord = {
      id: input.job.id,
      job: input.job,
      inputPaths: input.inputPaths.map((p) => path.resolve(p)),
      outputDir: path.resolve(input.outputDir),
      inputSummaries: input.inputSummaries ?? [],
      state: 'queued',
      outputPath: null,
      attempts: 0,
      repairAttempts: 0,
      progress: null,
      stderrTail: [],
      verification: null,
      error: null,
      skipped: false,
      pid: null,
    };
    this.records.set(record.id, record);
    this.order.push(record.id);
    this.emitEvent({ type: 'state', jobId: record.id, state: 'queued' });
    queueMicrotask(() => this.pump());
    return record;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.pump();
  }

  cancelJob(jobId: string): void {
    const record = this.records.get(jobId);
    if (!record) return;
    if (record.state === 'queued') {
      this.cancelRequested.add(jobId);
      this.transition(record, 'canceled');
      this.emitEvent({ type: 'progress', jobId: record.id, message: 'Job canceled before start.' });
      return;
    }
    if (record.state === 'running' || record.state === 'verifying' || record.state === 'repairing') {
      this.cancelRequested.add(jobId);
      const runner = this.runners.get(jobId);
      if (runner) runner.cancel();
      return;
    }
  }

  cancelAll(): void {
    for (const id of this.order) {
      const record = this.records.get(id);
      if (!record) continue;
      if (record.state === 'queued' || record.state === 'running' || record.state === 'verifying' || record.state === 'repairing') {
        this.cancelJob(id);
      }
    }
  }

  retryJob(jobId: string): void {
    if (this.disposed) throw new Error('JobQueue has been disposed.');
    const record = this.records.get(jobId);
    if (!record) throw new Error(`Unknown job id "${jobId}".`);
    if (record.state !== 'failed' && record.state !== 'canceled') {
      throw new Error(`Job "${jobId}" cannot be retried from state "${record.state}".`);
    }
    this.cancelRequested.delete(jobId);
    record.error = null;
    record.verification = null;
    record.repairAttempts = 0;
    record.progress = null;
    record.skipped = false;
    this.transition(record, 'queued');
    queueMicrotask(() => this.pump());
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAll();
    this.removeAllListeners();
  }

  private pump(): void {
    if (this.disposed || this.paused) return;
    while (this.active < this.options.concurrency) {
      const next = this.order
        .map((id) => this.records.get(id))
        .find((record) => record !== undefined && record.state === 'queued');
      if (!next) break;
      this.active += 1;
      void this.runJob(next).finally(() => {
        this.active -= 1;
        this.pump();
      });
    }
  }

  private async runJob(record: QueueJobRecord): Promise<void> {
    if (this.cancelRequested.has(record.id)) {
      this.transition(record, 'canceled');
      return;
    }
    record.attempts += 1;
    this.transition(record, 'running');

    try {
      // Resolve guard (paths / conflicts) fresh each execution attempt.
      let guarded: GuardedJob;
      try {
        guarded = await validateAndResolveJob(record.job, record.inputPaths, record.outputDir, this.guardOptions());
      } catch (error) {
        if (this.cancelRequested.has(record.id)) {
          this.transition(record, 'canceled');
          return;
        }
        record.error = (error as Error).message;
        this.emitEvent({ type: 'error', jobId: record.id, message: record.error });
        this.transition(record, 'failed');
        return;
      }

      record.outputPath = guarded.outputPath;
      if (guarded.skipped) {
        record.skipped = true;
        record.error = null;
        this.emitEvent({ type: 'log', jobId: record.id, message: `Skipped: output already exists at ${guarded.outputPath}` });
        this.transition(record, 'succeeded');
        return;
      }

      const inputDuration = await this.resolveDuration(guarded);
      this.emitEvent({ type: 'log', jobId: record.id, lines: guarded.resolvedArgv });

      let currentArgv = guarded.resolvedArgv;
      let lastFailure: { stderr: string; exitCode: number | null } | null = null;

      for (let attemptIndex = 0; attemptIndex <= this.options.maxRepairAttempts; attemptIndex += 1) {
        if (this.cancelRequested.has(record.id)) {
          this.transition(record, 'canceled');
          return;
        }

        const result = await this.executeOnce(record, currentArgv, inputDuration);
        if (result.canceled || this.cancelRequested.has(record.id)) {
          this.transition(record, 'canceled');
          return;
        }

        if (result.exitCode === 0) {
          this.transition(record, 'verifying');
          const verification = await verifyOutputMedia(this.options.ffprobePath, guarded.outputPath);
          if (this.cancelRequested.has(record.id)) {
            this.transition(record, 'canceled');
            return;
          }
          if (verification.valid && verification.summary) {
            record.verification = verification.summary;
            record.error = null;
            this.emitEvent({ type: 'verification', jobId: record.id, verification: verification.summary });
            this.transition(record, 'succeeded');
            return;
          }
          record.error = verification.reason ?? 'Output verification failed.';
          lastFailure = { stderr: `${result.stderr}\n${record.error}`, exitCode: result.exitCode };
        } else {
          lastFailure = { stderr: result.stderr, exitCode: result.exitCode };
          record.error = cleanStderr(result.stderr, 10) || `ffmpeg exited with code ${result.exitCode}`;
        }

        this.emitEvent({ type: 'error', jobId: record.id, message: record.error });

        if (attemptIndex >= this.options.maxRepairAttempts || !this.options.repairClient) {
          // If we used all repair attempts (or there is no repair client), fail.
          this.transition(record, 'failed');
          return;
        }

        record.repairAttempts += 1;
        this.transition(record, 'repairing');
        this.emitEvent({
          type: 'repair',
          jobId: record.id,
          attempt: record.repairAttempts,
          message: `Repair attempt ${record.repairAttempts}: ${record.error}`,
        });

        let fixedArgv: string[];
        try {
          fixedArgv = await this.buildRepairArgv(record, guarded, currentArgv, lastFailure.stderr);
        } catch (error) {
          record.error = `Repair failed: ${(error as Error).message}`;
          this.emitEvent({ type: 'error', jobId: record.id, message: record.error });
          this.transition(record, 'failed');
          return;
        }

        if (this.cancelRequested.has(record.id)) {
          this.transition(record, 'canceled');
          return;
        }

        currentArgv = fixedArgv;
        this.transition(record, 'running');
        this.emitEvent({ type: 'log', jobId: record.id, lines: currentArgv });
      }

      this.transition(record, 'failed');
    } catch (error) {
      if (this.cancelRequested.has(record.id)) {
        this.transition(record, 'canceled');
        return;
      }
      record.error = (error as Error).message;
      this.emitEvent({ type: 'error', jobId: record.id, message: record.error });
      this.transition(record, 'failed');
    }
  }

  private async resolveDuration(guarded: GuardedJob): Promise<number | null> {
    const firstIndex = guarded.job.inputIndices[0];
    if (firstIndex === undefined) return null;
    const summary = await this.findInputSummary(guarded, firstIndex);
    return summary?.durationSec ?? null;
  }

  private async findInputSummary(guarded: GuardedJob, index: number): Promise<MediaProbeSummary | null> {
    // Output may be longer/shorter than input; use the first referenced input's
    // duration for percentage progress. Probe on demand when not provided.
    try {
      const inputPath = guarded.inputPaths[index];
      if (!inputPath) return null;
      // Make a copy of the input into a temp name if the input is an image; probeMedia handles images.
      return await probeMedia(this.options.ffprobePath, inputPath);
    } catch {
      return null;
    }
  }

  private async executeOnce(
    record: QueueJobRecord,
    argv: string[],
    durationSec: number | null,
  ): Promise<{ exitCode: number | null; stderr: string; canceled: boolean }> {
    const runner = runFfmpegProcess(this.options.ffmpegPath, argv, {
      durationSec,
      ...(this.options.killGraceMs !== undefined ? { killGraceMs: this.options.killGraceMs } : {}),
      onProgress: (sample) => {
        record.progress = sample;
        this.emitEvent({ type: 'progress', jobId: record.id, progress: sample });
      },
      onStderrLine: () => {
        // Stderr lines are captured in the runner tail; avoid flooding events.
      },
    });
    this.runners.set(record.id, runner);
    record.pid = runner.pid ?? null;
    try {
      const result = await runner.done;
      record.stderrTail = result.stderrTail.slice(-200);
      return { exitCode: result.exitCode, stderr: result.stderr, canceled: result.canceled };
    } finally {
      record.pid = null;
      this.runners.delete(record.id);
    }
  }

  private async buildRepairArgv(
    record: QueueJobRecord,
    guarded: GuardedJob,
    failingArgv: string[],
    rawStderr: string,
  ): Promise<string[]> {
    const client = this.options.repairClient;
    if (!client) throw new Error('No repair client configured.');
    const inputs: MediaProbeSummary[] = [];
    for (const inputPath of guarded.inputPaths) {
      try {
        inputs.push(await probeMedia(this.options.ffprobePath, inputPath));
      } catch {
        // Inputs may be synthetic or missing; repair context is best-effort.
      }
    }
    const hardware = this.options.hardware ?? DEFAULT_HARDWARE;
    const proposal = await proposeRepair(client, {
      job: record.job,
      resolvedArgv: failingArgv,
      rawStderr,
      inputs,
      hardware,
    });

    // Rebuild a JobSpec from the repaired argv and re-validate through guard.
    const repairedJob: JobSpec = {
      ...record.job,
      argv: proposal.fixedArgv,
      outputFileName: path.basename(guarded.outputPath),
    };
    validateJobSpec(repairedJob, guarded.inputPaths, {
      ...(this.options.conflictPolicy !== undefined ? { conflictPolicy: this.options.conflictPolicy } : {}),
      ...(this.options.allowNetworkProtocols !== undefined
        ? { allowNetworkProtocols: this.options.allowNetworkProtocols }
        : {}),
    });
    // Substitute placeholders into resolved argv using same capture semantics as guard.
    const resolved = await this.resolveRepairedArgv(repairedJob, guarded);
    return resolved;
  }

  private async resolveRepairedArgv(job: JobSpec, guarded: GuardedJob): Promise<string[]> {
    const tempGuarded = await validateAndResolveJob(job, guarded.inputPaths, recordDirOf(guarded), {
      conflictPolicy: 'overwrite',
      ...(this.options.allowNetworkProtocols !== undefined
        ? { allowNetworkProtocols: this.options.allowNetworkProtocols }
        : {}),
    });
    // Keep the original resolved output path stable across repairs.
    return tempGuarded.resolvedArgv.map((arg) => (arg === tempGuarded.outputPath ? guarded.outputPath : arg));
  }
}

function recordDirOf(guarded: GuardedJob): string {
  return path.dirname(guarded.outputPath);
}

export { DEFAULT_HARDWARE };
