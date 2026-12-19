import type { MediaProbeSummary, PresetTemplate, QueueJobState, RiskLevel } from '../../../shared/channels';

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
  return `${Math.round(fps * 10) / 10} FPS`;
}

export function formatSizeDelta(inputBytes: number | null, outputBytes: number): string | null {
  if (!inputBytes || inputBytes <= 0 || outputBytes <= 0) return null;
  const pct = Math.round(((outputBytes - inputBytes) / inputBytes) * 100);
  if (pct === 0) return '0%';
  return pct > 0 ? `+${pct}%` : `${pct}%`;
}

export interface MediaMetaChips {
  primary: string[];
  hasHdr: boolean;
  bitDepthLabel: string | null;
  trackLabel: string | null;
}

export function extractMediaChips(file: MediaProbeSummary): MediaMetaChips {
  const v = file.videoStreams[0];
  const a = file.audioStreams[0];
  const primary: string[] = [];
  let hasHdr = false;
  let bitDepthLabel: string | null = null;

  if (v) {
    primary.push(`${v.width}×${v.height}`);
    primary.push(v.codec.toUpperCase());
    if (v.fps && Number.isFinite(v.fps)) {
      primary.push(`${Math.round(v.fps * 100) / 100} FPS`);
    }
    if (v.bitDepth && v.bitDepth > 8) {
      bitDepthLabel = `${v.bitDepth}-bit`;
    }
    hasHdr = v.isHdr || file.videoStreams.some((stream) => stream.isHdr);
  } else if (a) {
    primary.push(a.codec.toUpperCase());
    if (a.channels !== null) primary.push(`${a.channels}ch`);
    if (a.sampleRate !== null) primary.push(`${(a.sampleRate / 1000).toFixed(a.sampleRate % 1000 === 0 ? 0 : 1)} kHz`);
  } else if (file.subtitleStreams.length > 0) {
    primary.push(`${file.subtitleStreams.length} 条字幕轨`);
  } else {
    primary.push(file.formatName.toUpperCase());
  }

  const tracks: string[] = [];
  if (v && file.audioStreams.length > 0) {
    tracks.push(`${file.audioStreams.length} 音轨`);
  }
  if (file.subtitleStreams.length > 0) {
    tracks.push(`${file.subtitleStreams.length} 字幕`);
  }

  return {
    primary,
    hasHdr,
    bitDepthLabel,
    trackLabel: tracks.length > 0 ? tracks.join(' · ') : null,
  };
}

export function mediaBadge(file: MediaProbeSummary): string {
  return extractMediaChips(file).primary.join(' · ');
}

export function isImageMedia(file: MediaProbeSummary): boolean {
  return ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'tif', 'tiff'].includes(
    file.ext.toLowerCase(),
  );
}

export const JOB_STATE_LABEL: Record<QueueJobState, string> = {
  queued: '排队中',
  running: '处理中',
  verifying: '核验中',
  succeeded: '已完成',
  repairing: 'AI 修复中',
  failed: '失败',
  canceled: '已取消',
};

export const JOB_STATE_TONE: Record<QueueJobState, string> = {
  queued: 'text-[var(--morf-text-muted)]',
  running: 'text-[var(--morf-accent)]',
  verifying: 'text-[var(--morf-cyan)]',
  succeeded: 'text-[var(--morf-success)]',
  repairing: 'text-[var(--morf-warning)]',
  failed: 'text-[var(--morf-danger)]',
  canceled: 'text-[var(--morf-text-muted)]',
};

export const JOB_STATE_BADGE: Record<QueueJobState, string> = {
  queued: 'bg-[var(--morf-surface-raised)] text-[var(--morf-text-muted)] border border-[var(--morf-border)]',
  running: 'bg-[var(--morf-accent-soft)] text-[var(--morf-accent)] border border-[var(--morf-accent)]/30',
  verifying: 'bg-[var(--morf-cyan)]/12 text-[var(--morf-cyan)] border border-[var(--morf-cyan)]/30',
  succeeded: 'bg-[var(--morf-success)]/12 text-[var(--morf-success)] border border-[var(--morf-success)]/30',
  repairing: 'bg-[var(--morf-warning)]/14 text-[var(--morf-warning)] border border-[var(--morf-warning)]/35',
  failed: 'bg-[var(--morf-danger)]/12 text-[var(--morf-danger)] border border-[var(--morf-danger)]/30',
  canceled: 'bg-[var(--morf-surface-raised)] text-[var(--morf-text-muted)] border border-[var(--morf-border)]',
};

export const RISK_LABEL: Record<RiskLevel, string> = {
  safe: '无损直出',
  reencode: '重编码',
  destructive: '覆写风险',
};

export const RISK_TONE: Record<string, string> = {
  safe: 'bg-[var(--morf-success)]/12 text-[var(--morf-success)] border border-[var(--morf-success)]/25',
  reencode: 'bg-[var(--morf-warning)]/12 text-[var(--morf-warning)] border border-[var(--morf-warning)]/25',
  destructive: 'bg-[var(--morf-danger)]/12 text-[var(--morf-danger)] border border-[var(--morf-danger)]/25',
};

export const PRESET_CATEGORY_LABEL: Record<string, string> = {
  all: '全部',
  transcode: '转码',
  compress: '压缩',
  trim: '裁剪',
  audio: '音频',
  subtitles: '字幕',
  gif: 'GIF',
  image: '图片',
  speed: '变速',
  concat: '拼接',
  custom: '自定义',
};

/** Interpolate `{{param}}` slots in a prompt preset template. */
export function renderPromptTemplate(
  template: string,
  preset: PresetTemplate,
  paramValues: Record<string, string | number>,
): string {
  const defaults: Record<string, string | number> = {};
  for (const parameter of preset.parameters) {
    defaults[parameter.key] = parameter.defaultValue;
  }
  return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (match, key: string) => {
    if (key.startsWith('INPUT_') || key === 'OUTPUT') return match;
    const supplied = paramValues[key];
    if (supplied !== undefined && supplied !== null && String(supplied).length > 0) {
      return String(supplied);
    }
    const fallback = defaults[key];
    return fallback !== undefined && fallback !== null ? String(fallback) : match;
  });
}

/** Zero-pad a numeric hours/minutes/seconds triplet into `HH:MM:SS`. */
export function formatHms(hours: number, minutes: number, seconds: number): string {
  const pad = (value: number): string => String(Math.max(0, Math.trunc(value))).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/** Parse `HH:MM:SS` (or `MM:SS` / plain seconds) into total seconds; null when invalid. */
export function parseHmsToSeconds(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds : null;
  }
  const parts = trimmed.split(':').map((part) => part.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  const last = parts[parts.length - 1] as string;
  if (!/^\d+(\.\d+)?$/.test(last)) return null;
  let total = Number(last);
  let multiplier = 60;
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    const part = parts[index] as string;
    if (!/^\d+$/.test(part)) return null;
    total += Number(part) * multiplier;
    multiplier *= 60;
  }
  return Number.isFinite(total) ? total : null;
}

/** Format total seconds into `HH:MM:SS` (rounded down to whole seconds). */
export function formatSecondsToHms(totalSeconds: number | null): string {
  if (totalSeconds === null || !Number.isFinite(totalSeconds) || totalSeconds < 0) return '00:00:00';
  const whole = Math.floor(totalSeconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;
  return formatHms(hours, minutes, seconds);
}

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
