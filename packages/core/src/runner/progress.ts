import type { QueueEvent } from '../schema/index.js';

export interface ProgressSample {
  /** 0..100, or null when the media duration is unknown / indeterminate. */
  percent: number | null;
  fps: number | null;
  speed: number | null;
  bitrateKbps: number | null;
  etaSec: number | null;
  outTimeSec: number | null;
  indeterminate: boolean;
  done: boolean;
}

export type ProgressPayload = NonNullable<QueueEvent['progress']>;

export interface ProgressParserOptions {
  /** Media duration in seconds used for percentage and ETA. Null = indeterminate. */
  durationSec: number | null;
  /** Invoked on each `progress=continue` / `progress=end` block. */
  onProgress?: (sample: ProgressSample) => void;
  /** Invoked for every complete line (useful for tests / debugging). */
  onLine?: (line: string) => void;
}

function parseNonNegativeNumber(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === 'N/A') return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

/** Parse an FFmpeg `out_time` clock (HH:MM:SS.sss) into seconds. */
export function parseClockToSeconds(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === 'N/A') return null;
  const negative = trimmed.startsWith('-');
  const body = negative ? trimmed.slice(1) : trimmed;
  const match = body.match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!match) {
    const numeric = Number(body);
    if (!Number.isFinite(numeric)) return null;
    return negative ? -numeric : numeric;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  if (!Number.isFinite(total)) return null;
  return negative ? -total : total;
}

function parseSpeed(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === 'N/A') return null;
  const stripped = trimmed.replace(/x$/i, '');
  const parsed = Number(stripped);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parse bitrate strings such as `128.0kbits/s` into kbps. */
export function parseBitrateToKbps(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === 'N/A') return null;
  const match = trimmed.match(/^([0-9.]+)\s*([kmg]?)bits\/s$/i);
  if (!match) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number) || number < 0) return null;
  const unit = (match[2] ?? '').toLowerCase();
  const multiplier = unit === 'g' ? 1_000_000 : unit === 'm' ? 1_000 : 1;
  return Math.round(number * multiplier * 100) / 100;
}

/**
 * Chunk-safe parser for FFmpeg `-progress pipe:1` output.
 *
 * `indeterminate` is true (with `percent: null` and `etaSec: null`) whenever the
 * input media duration is unknown (`durationSec === null` or non-positive).
 */
export class ProgressParser {
  private readonly durationSec: number | null;
  private readonly onProgress: ((sample: ProgressSample) => void) | undefined;
  private readonly onLine: ((line: string) => void) | undefined;

  private buffer = '';
  private frame: number | null = null;
  private fps: number | null = null;
  private bitrate: string | null = null;
  private speed: number | null = null;
  private outTimeSec: number | null = null;
  private done = false;

  constructor(options: ProgressParserOptions) {
    this.durationSec =
      typeof options.durationSec === 'number' &&
      Number.isFinite(options.durationSec) &&
      options.durationSec > 0
        ? options.durationSec
        : null;
    this.onProgress = options.onProgress;
    this.onLine = options.onLine;
  }

  get isIndeterminate(): boolean {
    return this.durationSec === null;
  }

  /** Feed an arbitrary chunk; handles partial lines split across chunks. */
  feed(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.consumeLine(line);
      newlineIndex = this.buffer.indexOf('\n');
    }
  }

  /** Flush a trailing partial line without emitting a synthetic progress block. */
  finish(): void {
    if (this.buffer.trim().length > 0) {
      const line = this.buffer.replace(/\r$/, '');
      this.buffer = '';
      this.onLine?.(line);
    }
  }

  private consumeLine(line: string): void {
    if (line.length > 0) this.onLine?.(line);
    const eq = line.indexOf('=');
    if (eq === -1) return;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();

    switch (key) {
      case 'frame':
        this.frame = parseNonNegativeNumber(value);
        break;
      case 'fps':
        this.fps = parseNonNegativeNumber(value);
        break;
      case 'bitrate':
        this.bitrate = value;
        break;
      case 'speed':
        this.speed = parseSpeed(value);
        break;
      case 'out_time_us': {
        // FFmpeg reports out_time_us in microseconds.
        const micros = parseNonNegativeNumber(value);
        if (micros !== null) this.outTimeSec = micros / 1_000_000;
        break;
      }
      case 'out_time_ms': {
        // Historical FFmpeg quirk: out_time_ms is also expressed in microseconds.
        if (this.outTimeSec === null) {
          const micros = parseNonNegativeNumber(value);
          if (micros !== null) this.outTimeSec = micros / 1_000_000;
        }
        break;
      }
      case 'out_time': {
        if (this.outTimeSec === null) {
          const seconds = parseClockToSeconds(value);
          if (seconds !== null) this.outTimeSec = seconds;
        }
        break;
      }
      case 'progress': {
        const done = value === 'end';
        this.done = done;
        this.emitSample(done);
        this.resetBlock();
        break;
      }
      default:
        break;
    }
  }

  private resetBlock(): void {
    this.frame = null;
    this.fps = null;
    this.bitrate = null;
    this.speed = null;
    this.outTimeSec = null;
  }

  private emitSample(done: boolean): void {
    const duration = this.durationSec;
    const indeterminate = duration === null;

    let percent: number | null = null;
    let etaSec: number | null = null;

    if (!indeterminate && duration !== null) {
      const outTime = this.outTimeSec;
      if (outTime !== null && outTime >= 0) {
        percent = Math.max(0, Math.min(100, Math.round((outTime / duration) * 100 * 100) / 100));
      }
      if (done) {
        percent = 100;
        etaSec = 0;
      } else if (percent !== null) {
        const remaining = Math.max(0, duration - (outTime ?? 0));
        if (remaining <= 0) {
          etaSec = 0;
        } else if (this.speed !== null && this.speed > 0) {
          etaSec = Math.round(remaining / this.speed);
        } else {
          etaSec = null;
        }
      }
    }

    this.onProgress?.({
      percent,
      fps: this.fps,
      speed: this.speed,
      bitrateKbps: this.bitrate !== null ? parseBitrateToKbps(this.bitrate) : null,
      etaSec,
      outTimeSec: this.outTimeSec,
      indeterminate,
      done,
    });
  }
}
