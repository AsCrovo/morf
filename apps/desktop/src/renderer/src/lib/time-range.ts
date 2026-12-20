import { formatHms } from './format';

export type TimeRangeMode = 'keep' | 'remove';

/** Default mode when opening the range builder without an explicit override. */
export const DEFAULT_TIME_RANGE_MODE: TimeRangeMode = 'keep';
/** Default end offset (seconds) of the first segment. */
export const DEFAULT_TIME_RANGE_END_SECONDS = 10;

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

/** Build the Chinese instruction for the given mode + segments. */
export function buildTimeRangePrompt(mode: TimeRangeMode, segments: TimeRangeSegment[]): string {
  if (mode === 'keep') {
    if (segments.length === 1) {
      const only = segments[0] as TimeRangeSegment;
      return `保留视频 ${segmentStartText(only)} 到 ${segmentEndText(only)} 之间的片段，优先不重编码无损导出`;
    }
    const ranges = segments.map((segment) => `${segmentStartText(segment)} 到 ${segmentEndText(segment)}`).join('、');
    return `仅保留视频 ${ranges} 的片段并按顺序无损拼接导出`;
  }
  if (segments.length === 1) {
    const only = segments[0] as TimeRangeSegment;
    return `把 ${segmentRangeText(only)} 的部分删去，其余部分拼接起来，优先不重编码无损导出`;
  }
  const ranges = segments.map((segment) => segmentRangeText(segment)).join('、');
  return `把 ${ranges} 的部分删去，其余部分按顺序拼接起来，优先不重编码无损导出`;
}

/** Validate all segments; returns the Chinese warning or null when valid. */
export function validateTimeRangeSegments(segments: TimeRangeSegment[]): string | null {
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as TimeRangeSegment;
    const start = segmentStartSeconds(segment);
    const end = segmentEndSeconds(segment);
    if (end <= start) {
      return segments.length > 1
        ? `第 ${index + 1} 段：结束时间必须晚于开始时间`
        : '结束时间必须晚于开始时间';
    }
  }
  return null;
}

/** Build a segment from total second offsets (clamped into H/M/S bounds). */
export function segmentFromSeconds(startSec: number, endSec: number): TimeRangeSegment {
  const clampInt = (value: number, max: number): number => Math.min(max, Math.max(0, Math.trunc(value)));
  return {
    startH: clampInt(startSec / 3600, 99),
    startM: clampInt((startSec % 3600) / 60, 59),
    startS: clampInt(startSec % 60, 59),
    endH: clampInt(endSec / 3600, 99),
    endM: clampInt((endSec % 3600) / 60, 59),
    endS: clampInt(endSec % 60, 59),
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
