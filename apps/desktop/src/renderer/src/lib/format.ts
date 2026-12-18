import type { MediaProbeSummary, QueueJobState } from '@morf/core';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const decimals = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unit]}`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m < 60) return `${m}m ${s}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function formatSpeed(speed: number | null): string {
  if (speed === null || !Number.isFinite(speed)) return '—';
  return `${speed.toFixed(2)}x`;
}

export function formatFps(fps: number | null): string {
  if (fps === null || !Number.isFinite(fps)) return '—';
  return `${Math.round(fps * 100) / 100} fps`;
}

export function mediaBadge(file: MediaProbeSummary): string {
  const v = file.videoStreams[0];
  if (v) {
    const parts = [`${v.width}x${v.height}`, v.codec];
    if (v.isHdr) parts.push('HDR');
    if (v.bitDepth && v.bitDepth > 8) parts.push(`${v.bitDepth}-bit`);
    return parts.join(' · ');
  }
  const a = file.audioStreams[0];
  if (a) {
    const parts = [a.codec];
    if (a.channels !== null) parts.push(`${a.channels}ch`);
    if (a.sampleRate !== null) parts.push(`${a.sampleRate} Hz`);
    return parts.join(' · ');
  }
  if (file.subtitleStreams.length > 0) return `${file.subtitleStreams.length} subtitle stream(s)`;
  return file.formatName;
}

export function isImageMedia(file: MediaProbeSummary): boolean {
  return ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'tif', 'tiff'].includes(
    file.ext.toLowerCase(),
  );
}

export const JOB_STATE_LABEL: Record<QueueJobState, string> = {
  queued: 'Queued',
  running: 'Running',
  verifying: 'Verifying',
  succeeded: 'Succeeded',
  repairing: 'Repairing',
  failed: 'Failed',
  canceled: 'Canceled',
};

export const JOB_STATE_TONE: Record<QueueJobState, string> = {
  queued: 'text-[var(--morf-text-muted)]',
  running: 'text-[var(--morf-accent)]',
  verifying: 'text-[var(--morf-accent)]',
  succeeded: 'text-[var(--morf-success)]',
  repairing: 'text-[var(--morf-warning)]',
  failed: 'text-[var(--morf-danger)]',
  canceled: 'text-[var(--morf-text-muted)]',
};

export const RISK_TONE: Record<string, string> = {
  safe: 'bg-[var(--morf-success)]/15 text-[var(--morf-success)]',
  reencode: 'bg-[var(--morf-warning)]/15 text-[var(--morf-warning)]',
  destructive: 'bg-[var(--morf-danger)]/15 text-[var(--morf-danger)]',
};

/** Pretty-print an argv array as a shell-style preview (never executed). */
export function formatArgvPreview(argv: string[]): string {
  return argv
    .map((arg) => (/[\s"']/.test(arg) ? `"${arg.replace(/(["\\])/g, '\\$1')}"` : arg))
    .join(' ');
}

/** Split an edited command preview string back into an argv array. */
export function parseArgvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (const ch of line) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        result.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) result.push(current);
  return result;
}
