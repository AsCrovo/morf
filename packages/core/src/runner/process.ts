import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import type { ProgressSample } from './progress.js';
import { ProgressParser } from './progress.js';

export interface RunFfmpegOptions {
  /** Media duration in seconds for progress percentage; null => indeterminate. */
  durationSec: number | null;
  /** Called for each parsed progress block. */
  onProgress?: (sample: ProgressSample) => void;
  /** Called for each stderr line (bounded capture still keeps a tail). */
  onStderrLine?: (line: string) => void;
  /** Optional abort signal that cancels the process. */
  signal?: AbortSignal;
  /** Milliseconds to wait after sending `q` before force-killing. Default 2000. */
  killGraceMs?: number;
  /** Maximum stderr lines retained in the result tail. Default 2000. */
  maxStderrLines?: number;
}

export interface RunFfmpegResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  canceled: boolean;
  stderrTail: string[];
  stderr: string;
  elapsedMs: number;
  lastProgress: ProgressSample | null;
}

export interface FfmpegRunnerHandle {
  readonly done: Promise<RunFfmpegResult>;
  cancel(): void;
  readonly pid: number | undefined;
}

const INJECTED_GLOBAL_FLAGS = ['-hide_banner', '-nostats', '-progress', 'pipe:1'] as const;

/**
 * Add `-hide_banner -nostats -progress pipe:1` unless equivalent flags are
 * already present. Never mutates the caller's array.
 */
export function buildFinalArgv(resolvedArgv: string[]): string[] {
  const hasProgress = resolvedArgv.some((arg) => arg === '-progress');
  const hasHideBanner = resolvedArgv.some((arg) => arg === '-hide_banner');
  const hasNoStats = resolvedArgv.some((arg) => arg === '-nostats');
  const prefix: string[] = [];
  if (!hasHideBanner) prefix.push('-hide_banner');
  if (!hasNoStats) prefix.push('-nostats');
  if (!hasProgress) prefix.push('-progress', 'pipe:1');
  return [...prefix, ...resolvedArgv];
}

function forceKillProcess(pid: number): void {
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true }, () => {
      // Best effort; process may already be gone.
    });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
}

/**
 * Run ffmpeg with `shell: false`, injected progress reporting, bounded stderr
 * capture, and cancellation support (graceful `q`, then force-kill).
 */
export function runFfmpegProcess(
  ffmpegPath: string,
  resolvedArgv: string[],
  options: RunFfmpegOptions,
): FfmpegRunnerHandle {
  const startedAt = Date.now();
  const killGraceMs = options.killGraceMs ?? 2_000;
  const maxStderrLines = options.maxStderrLines ?? 2_000;
  const finalArgv = buildFinalArgv(resolvedArgv);

  const child = spawn(ffmpegPath, finalArgv, {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;

  let canceled = false;
  let killTimer: NodeJS.Timeout | null = null;
  let settled = false;
  let stderrBuffer = '';
  const stderrRing: string[] = [];
  let lastProgress: ProgressSample | null = null;

  const parser = new ProgressParser({
    durationSec: options.durationSec,
    onProgress: (sample) => {
      lastProgress = sample;
      options.onProgress?.(sample);
    },
  });

  const pushStderrLine = (line: string): void => {
    if (line.length === 0) return;
    stderrRing.push(line);
    if (stderrRing.length > maxStderrLines) {
      stderrRing.splice(0, stderrRing.length - maxStderrLines);
    }
    options.onStderrLine?.(line);
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    parser.feed(chunk);
  });
  child.stdin.on('error', () => {
    // stdin may close before the cancel write completes; ignore EPIPE.
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrBuffer += chunk;
    let newlineIndex = stderrBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = stderrBuffer.slice(0, newlineIndex);
      stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      pushStderrLine(line);
      newlineIndex = stderrBuffer.indexOf('\n');
    }
  });

  let resolveDone!: (result: RunFfmpegResult) => void;
  const done = new Promise<RunFfmpegResult>((resolve) => {
    resolveDone = resolve;
  });

  const cleanupTimers = (): void => {
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return;
    settled = true;
    cleanupTimers();
    parser.finish();
    if (stderrBuffer.trim().length > 0) {
      pushStderrLine(stderrBuffer.replace(/\r$/, ''));
      stderrBuffer = '';
    }
    resolveDone({
      exitCode,
      signal,
      canceled,
      stderrTail: [...stderrRing],
      stderr: stderrRing.join('\n'),
      elapsedMs: Date.now() - startedAt,
      lastProgress,
    });
  };

  child.on('error', (error) => {
    pushStderrLine(`Failed to spawn ${ffmpegPath}: ${error.message}`);
    finish(null, null);
  });

  child.on('close', (code, signal) => {
    finish(code, signal ?? null);
  });

  const cancel = (): void => {
    if (settled || canceled) return;
    canceled = true;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write('q\n');
      }
    } catch {
      // stdin may already be closed
    }
    if (options.signal) {
      // caller owns signal; we simply honor cancellation from it
    }
    killTimer = setTimeout(() => {
      if (settled) return;
      const pid = child.pid;
      if (pid !== undefined) forceKillProcess(pid);
    }, killGraceMs);
  };

  if (options.signal) {
    if (options.signal.aborted) {
      cancel();
    } else {
      options.signal.addEventListener('abort', cancel, { once: true });
    }
  }

  return {
    done,
    cancel,
    get pid() {
      return child.pid;
    },
  };
}
