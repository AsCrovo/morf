import { formatHms } from '../lib/format';

export type TimeRangeMode = 'keep' | 'remove';

/** Default mode when opening the range builder without an explicit override. */
export const DEFAULT_TIME_RANGE_MODE: TimeRangeMode = 'keep';
/** Default end offset (seconds) of the first segment. */
export const DEFAULT_TIME_RANGE_END_SECONDS = 10;
/** Maximum representable timestamp in the H:M:S inputs (99:59:59). */
export const MAX_TIME_RANGE_SECONDS = 99 * 3600 + 59 * 60 + 59;
/** Hard cap on rows so the compact panel stays usable at 960x640. */
export const MAX_TIME_RANGE_SEGMENTS = 12;

export interface TimeRangeSegment {
  /** Hours 0..99 */
  startH: number;
  /** Minutes 0..59 */
  startM: number;
  /** Seconds 0..59 */
  startS: number;
  endH: number;
  endM: number;
  endS: number;
}

export interface TimeRangeParam {
  start: string;
  end: string;
}

export interface TimeRangeValidationOptions {
  /** Mode used for overlap checks (keep mode rejects overlapping ranges). */
  mode?: TimeRangeMode;
  /** Known media duration in seconds (enables duration warnings). */
  durationSec?: number | null | undefined;
}

export interface TimeRangeValidationResult {
  /** Hard error that blocks filling the prompt / generating a plan. */
  error: string | null;
  /** Non-blocking warnings (e.g. exceeding the known media duration). */
  warnings: string[];
}

export function segmentStartSeconds(segment: TimeRangeSegment): number {
  return segment.startH * 3600 + segment.startM * 60 + segment.startS;
}

export function segmentEndSeconds(segment: TimeRangeSegment): number {
  return segment.endH * 3600 + segment.endM * 60 + segment.endS;
}

export function segmentStartText(segment: TimeRangeSegment): string {
  return formatHms(segment.startH, segment.startM, segment.startS);
}

export function segmentEndText(segment: TimeRangeSegment): string {
  return formatHms(segment.endH, segment.endM, segment.endS);
}

export function segmentRangeText(segment: TimeRangeSegment): string {
  return `${segmentStartText(segment)}-${segmentEndText(segment)}`;
}

/**
 * Build the Chinese instruction for the given mode + segments.
 *
 * - Single range keeps the established phrasing used by the single-range
 *   prompt presets (`remove-time-range` / `lossless-trim`).
 * - Multiple ranges use the explicit multi-range phrasing shared with the Rust
 *   `multi_range::build_multi_range_prompt` renderer:
 *   `保留以下多个区间并按顺序无损拼接：00:00:00-00:01:30、00:03:00-00:05:00`
 *   `删除以下多个区间，将剩余部分按顺序无损拼接：00:01:00-00:02:00、00:04:00-00:05:00`
 */
export function buildTimeRangePrompt(mode: TimeRangeMode, segments: TimeRangeSegment[]): string {
  if (mode === 'keep') {
    if (segments.length === 1) {
      const only = segments[0] as TimeRangeSegment;
      return `保留视频 ${segmentStartText(only)} 到 ${segmentEndText(only)} 之间的片段，优先不重编码无损导出`;
    }
    const ranges = segments.map((segment) => segmentRangeText(segment)).join('、');
    return `保留以下多个区间并按顺序无损拼接：${ranges}`;
  }
  if (segments.length === 1) {
    const only = segments[0] as TimeRangeSegment;
    return `把 ${segmentRangeText(only)} 的部分删去，其余部分拼接起来，优先不重编码无损导出`;
  }
  const ranges = segments.map((segment) => segmentRangeText(segment)).join('、');
  return `删除以下多个区间，将剩余部分按顺序无损拼接：${ranges}`;
}

/**
 * Validate all segments; returns the hard Chinese error or null when valid.
 *
 * - Every segment must satisfy `start < end`.
 * - In `keep` mode, overlapping ranges are rejected so the user never gets
 *   duplicated footage in the concatenated output (adjacent ranges are fine).
 */
export function validateTimeRangeSegments(
  segments: TimeRangeSegment[],
  options: TimeRangeValidationOptions = {},
): string | null {
  if (segments.length === 0) return '请至少填写 1 个时间区间';
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as TimeRangeSegment;
    const start = segmentStartSeconds(segment);
    const end = segmentEndSeconds(segment);
    if (end <= start) {
      return segments.length > 1
        ? `第 ${index + 1} 段：开始时间必须小于结束时间`
        : '开始时间必须小于结束时间';
    }
  }
  const mode = options.mode ?? DEFAULT_TIME_RANGE_MODE;
  if (mode === 'keep' && segments.length > 1) {
    const ordered = segments
      .map((segment, index) => ({
        index,
        start: segmentStartSeconds(segment),
        end: segmentEndSeconds(segment),
      }))
      .sort((a, b) => a.start - b.start || a.index - b.index);
    for (let i = 1; i < ordered.length; i += 1) {
      const previous = ordered[i - 1] as { index: number; start: number; end: number };
      const current = ordered[i] as { index: number; start: number; end: number };
      if (current.start < previous.end) {
        return `第 ${previous.index + 1} 段与第 ${current.index + 1} 段存在重叠，请调整时间范围以避免重复片段`;
      }
    }
  }
  return null;
}

/**
 * Non-blocking Chinese warnings for the current segments, e.g. a segment that
 * runs past the known media duration (probe durations can be slightly off, so
 * this warns instead of blocking).
 */
export function timeRangeWarnings(
  segments: TimeRangeSegment[],
  durationSec?: number | null,
): string[] {
  if (
    durationSec === null ||
    durationSec === undefined ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0
  ) {
    return [];
  }
  const warnings: string[] = [];
  const limit = Math.floor(durationSec);
  segments.forEach((segment, index) => {
    const end = segmentEndSeconds(segment);
    if (end > limit) {
      const prefix = segments.length > 1 ? `第 ${index + 1} 段` : '';
      warnings.push(
        `${prefix}结束时间 ${segmentEndText(segment)} 超出参考时长 ${formatHms(
          Math.floor(limit / 3600),
          Math.floor((limit % 3600) / 60),
          limit % 60,
        )}，超出部分会被自动截断或忽略`,
      );
    }
  });
  return warnings;
}

/** Combined validation used by the builder UI. */
export function validateTimeRangeState(
  mode: TimeRangeMode,
  segments: TimeRangeSegment[],
  durationSec?: number | null,
): TimeRangeValidationResult {
  return {
    error: validateTimeRangeSegments(segments, { mode, durationSec }),
    warnings: timeRangeWarnings(segments, durationSec),
  };
}

/** Build a segment from total second offsets (clamped into H/M/S bounds). */
export function segmentFromSeconds(startSec: number, endSec: number): TimeRangeSegment {
  const clampInt = (value: number, max: number): number => Math.min(max, Math.max(0, Math.trunc(value)));
  const safeStart = Math.max(0, startSec);
  const safeEnd = Math.max(0, endSec);
  return {
    startH: clampInt(safeStart / 3600, 99),
    startM: clampInt((safeStart % 3600) / 60, 59),
    startS: clampInt(safeStart % 60, 59),
    endH: clampInt(safeEnd / 3600, 99),
    endM: clampInt((safeEnd % 3600) / 60, 59),
    endS: clampInt(safeEnd % 60, 59),
  };
}

/**
 * Default first segment: starts at `00:00:00`, ends at `00:00:10` (clamped to
 * the known media duration when it is shorter, always at least 1 second so the
 * range stays valid).
 */
export function defaultTimeRangeSegment(durationSec?: number | null): TimeRangeSegment {
  const upperBound =
    durationSec !== null && durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0
      ? Math.min(DEFAULT_TIME_RANGE_END_SECONDS, Math.max(1, Math.floor(durationSec)))
      : DEFAULT_TIME_RANGE_END_SECONDS;
  return segmentFromSeconds(0, upperBound);
}

/**
 * Smart default for a newly appended row: start = previous row's end time,
 * end = start + 10s clamped to the known media duration (always at least one
 * second so the new row starts valid even when the previous row already
 * reached the end of the media).
 */
export function nextTimeRangeSegment(
  previous: TimeRangeSegment | undefined,
  durationSec?: number | null,
): TimeRangeSegment {
  const knownDuration =
    durationSec !== null && durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0
      ? Math.max(1, Math.floor(durationSec))
      : null;
  const previousEnd = previous ? segmentEndSeconds(previous) : 0;
  const start = Math.min(previousEnd, MAX_TIME_RANGE_SECONDS - 1);
  let end = Math.min(start + DEFAULT_TIME_RANGE_END_SECONDS, MAX_TIME_RANGE_SECONDS);
  if (knownDuration !== null) {
    end = Math.min(end, knownDuration);
  }
  if (end <= start) {
    end = Math.min(start + 1, MAX_TIME_RANGE_SECONDS);
  }
  return segmentFromSeconds(start, end);
}

/** Serialize segments into the preset `ranges` parameter (JSON array string). */
export function serializeTimeRangesParam(segments: TimeRangeSegment[]): string {
  const ranges: TimeRangeParam[] = segments.map((segment) => ({
    start: segmentStartText(segment),
    end: segmentEndText(segment),
  }));
  return JSON.stringify(ranges);
}

/**
 * Parse the preset `ranges` parameter (JSON array, or `start-end;...` text)
 * back into segments; returns null when the value is malformed.
 */
export function parseTimeRangesParam(value: unknown): TimeRangeSegment[] | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const trimmed = value.trim();
  const parseText = (startText: string, endText: string): TimeRangeSegment | null => {
    const startParts = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(startText.trim());
    const endParts = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(endText.trim());
    if (!startParts || !endParts) return null;
    const segment: TimeRangeSegment = {
      startH: Number(startParts[1]),
      startM: Number(startParts[2]),
      startS: Number(startParts[3]),
      endH: Number(endParts[1]),
      endM: Number(endParts[2]),
      endS: Number(endParts[3]),
    };
    if (segment.startM > 59 || segment.startS > 59 || segment.endM > 59 || segment.endS > 59) {
      return null;
    }
    return segment;
  };
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed) || parsed.length === 0) return null;
      const segments: TimeRangeSegment[] = [];
      for (const entry of parsed) {
        if (typeof entry === 'string') {
          const [startText, endText] = entry.split('-');
          if (!startText || !endText) return null;
          const segment = parseText(startText, endText);
          if (!segment) return null;
          segments.push(segment);
          continue;
        }
        if (entry && typeof entry === 'object') {
          const record = entry as { start?: unknown; end?: unknown };
          if (typeof record.start !== 'string' || typeof record.end !== 'string') return null;
          const segment = parseText(record.start, record.end);
          if (!segment) return null;
          segments.push(segment);
          continue;
        }
        return null;
      }
      return segments;
    } catch {
      return null;
    }
  }
  const segments: TimeRangeSegment[] = [];
  for (const part of trimmed.split(/[;；\n\r]/)) {
    const entry = part.trim();
    if (entry.length === 0) continue;
    const [startText, endText] = entry.split('-');
    if (!startText || !endText) return null;
    const segment = parseText(startText, endText);
    if (!segment) return null;
    segments.push(segment);
  }
  return segments.length > 0 ? segments : null;
}

/** Parse the preset `mode` parameter into a `TimeRangeMode` (defaults to keep). */
export function parseTimeRangeModeParam(value: unknown): TimeRangeMode {
  return typeof value === 'string' && value.trim().toLowerCase() === 'remove' ? 'remove' : 'keep';
}
