import { Clock, Plus, Scissors, Trash2, Wand2, X } from 'lucide-react';
import { useMemo, useState } from 'react';

import { formatSecondsToHms, parseHmsToSeconds } from '../lib/format';
import {
  buildTimeRangePrompt,
  defaultTimeRangeSegment,
  DEFAULT_TIME_RANGE_MODE,
  MAX_TIME_RANGE_SEGMENTS,
  nextTimeRangeSegment,
  segmentEndSeconds,
  segmentEndText,
  segmentFromSeconds,
  segmentRangeText,
  segmentStartSeconds,
  segmentStartText,
  serializeTimeRangesParam,
  validateTimeRangeState,
  type TimeRangeMode,
  type TimeRangeParam,
  type TimeRangeSegment,
} from '../lib/time-range';
import { useMorfStore } from '../store/useMorfStore';

export type { TimeRangeMode, TimeRangeParam, TimeRangeSegment };

export interface TimeRangeOfflineParams {
  mode: TimeRangeMode;
  ranges: TimeRangeParam[];
  /** `start-end;start-end` text accepted by the Rust `ranges` parameter parser. */
  rangesText: string;
  /** JSON array string accepted by the Rust `ranges` parameter parser. */
  rangesJson: string;
  prompt: string;
}

export interface TimeRangeFillParams {
  mode: TimeRangeMode;
  ranges: TimeRangeParam[];
  rangesText: string;
  rangesJson: string;
  prompt: string;
}

export interface TimeRangeBuilderProps {
  /** Initial mode when mounted. */
  initialMode?: TimeRangeMode;
  /** Optional initial rows (e.g. restored from preset params). */
  initialSegments?: TimeRangeSegment[];
  /** Known media duration in seconds (shows reference hint + 设为片尾). */
  durationSec?: number | null;
  /**
   * Handler for the deterministic offline plan button. `capability` limits
   * when the button is enabled: `single-keep` only supports 1 kept segment
   * (lossless-trim command preset); `multi` supports both modes and any number
   * of rows (multi-range preset).
   */
  onRenderOffline?: (params: TimeRangeOfflineParams) => void | Promise<void>;
  offlineCapability?: 'single-keep' | 'multi';
  /** Label for the offline render button. */
  offlineLabel?: string;
  /** Label for the primary fill-prompt button (defaults to `一键填入输入框`). */
  fillLabel?: string;
  /** Optional custom labels for the keep/remove segmented toggle. */
  modeLabels?: { keep: string; remove: string };
  /** Called after `一键填入输入框` writes the prompt (before focus). */
  onFilled?: (params: TimeRangeFillParams) => void;
  /** Optional close handler when rendered as an inline panel inside PromptConsole. */
  onClose?: () => void;
}

interface HmsFieldProps {
  label: string;
  hours: number;
  minutes: number;
  seconds: number;
  onChange: (next: { h: number; m: number; s: number }) => void;
  testId?: string;
}

function HmsField({ label, hours, minutes, seconds, onChange, testId }: HmsFieldProps): React.JSX.Element {
  const clamp = (value: string, max: number): number => {
    if (value.trim().length === 0) return 0;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return 0;
    return Math.min(max, Math.max(0, Math.trunc(parsed)));
  };
  const inputClass =
    'morf-no-spinner tabular-nums w-9 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-1 py-0.5 text-center font-mono text-xs text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)] focus-visible:outline-2 focus-visible:outline-[var(--morf-accent)] focus-visible:outline-offset-1';

  return (
    <div className="flex items-center gap-1.5" data-testid={testId}>
      <span className="w-[46px] shrink-0 text-[11px] font-medium text-[var(--morf-text-secondary)]">
        {label}
      </span>
      <div className="flex items-center gap-1">
        <label className="flex items-center gap-0.5">
          <input
            type="number"
            inputMode="numeric"
            min={0}
            max={99}
            step={1}
            value={hours}
            onChange={(event) => onChange({ h: clamp(event.target.value, 99), m: minutes, s: seconds })}
            className={inputClass}
            aria-label={`${label} 时`}
            title="时 (0–99)"
          />
          <span className="text-[10.5px] text-[var(--morf-text-muted)]">时</span>
        </label>
        <span className="font-mono text-[11px] text-[var(--morf-text-muted)]" aria-hidden>
          :
        </span>
        <label className="flex items-center gap-0.5">
          <input
            type="number"
            inputMode="numeric"
            min={0}
            max={59}
            step={1}
            value={minutes}
            onChange={(event) => onChange({ h: hours, m: clamp(event.target.value, 59), s: seconds })}
            className={inputClass}
            aria-label={`${label} 分`}
            title="分 (0–59)"
          />
          <span className="text-[10.5px] text-[var(--morf-text-muted)]">分</span>
        </label>
        <span className="font-mono text-[11px] text-[var(--morf-text-muted)]" aria-hidden>
          :
        </span>
        <label className="flex items-center gap-0.5">
          <input
            type="number"
            inputMode="numeric"
            min={0}
            max={59}
            step={1}
            value={seconds}
            onChange={(event) => onChange({ h: hours, m: minutes, s: clamp(event.target.value, 59) })}
            className={inputClass}
            aria-label={`${label} 秒`}
            title="秒 (0–59)"
          />
          <span className="text-[10.5px] text-[var(--morf-text-muted)]">秒</span>
        </label>
      </div>
    </div>
  );
}

export function TimeRangeBuilder({
  initialMode = DEFAULT_TIME_RANGE_MODE,
  initialSegments,
  durationSec = null,
  onRenderOffline,
  offlineCapability = 'multi',
  offlineLabel,
  fillLabel,
  modeLabels,
  onFilled,
  onClose,
}: TimeRangeBuilderProps): React.JSX.Element {
  const setUserPrompt = useMorfStore((state) => state.setUserPrompt);
  const requestPromptFocus = useMorfStore((state) => state.requestPromptFocus);
  const pushNotice = useMorfStore((state) => state.pushNotice);

  const [mode, setMode] = useState<TimeRangeMode>(initialMode);
  const [segments, setSegments] = useState<TimeRangeSegment[]>(() =>
    initialSegments && initialSegments.length > 0
      ? initialSegments
      : [defaultTimeRangeSegment(durationSec)],
  );

  const validation = useMemo(
    () => validateTimeRangeState(mode, segments, durationSec),
    [mode, segments, durationSec],
  );
  const validationError = validation.error;
  const warnings = validation.warnings;
  const prompt = useMemo(() => buildTimeRangePrompt(mode, segments), [mode, segments]);
  const valid = validationError === null;

  const updateSegment = (index: number, patch: Partial<TimeRangeSegment>): void => {
    setSegments((prev) => prev.map((segment, i) => (i === index ? { ...segment, ...patch } : segment)));
  };

  const addSegment = (): void => {
    setSegments((prev) => {
      if (prev.length >= MAX_TIME_RANGE_SEGMENTS) return prev;
      const last = prev[prev.length - 1];
      return [...prev, nextTimeRangeSegment(last, durationSec)];
    });
  };

  const removeSegment = (index: number): void => {
    setSegments((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== index) : prev));
  };

  const setSegmentEndToTail = (index: number): void => {
    if (durationSec === null || !Number.isFinite(durationSec) || durationSec <= 0) return;
    const whole = Math.max(1, Math.floor(durationSec));
    const hours = Math.min(99, Math.floor(whole / 3600));
    const minutes = Math.min(59, Math.floor((whole % 3600) / 60));
    const seconds = Math.min(59, whole % 60);
    updateSegment(index, { endH: hours, endM: minutes, endS: seconds });
  };

  const onFillPrompt = (): void => {
    if (!valid) {
      pushNotice('warning', validationError ?? '请检查时间区间设置');
      return;
    }
    setUserPrompt(prompt);
    const ranges: TimeRangeParam[] = segments.map((segment) => ({
      start: segmentStartText(segment),
      end: segmentEndText(segment),
    }));
    onFilled?.({
      mode,
      ranges,
      rangesText: ranges.map((range) => `${range.start}-${range.end}`).join(';'),
      rangesJson: serializeTimeRangesParam(segments),
      prompt,
    });
    // Wait one frame so the textarea (potentially re-mounted) receives focus.
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => requestPromptFocus());
    } else {
      requestPromptFocus();
    }
    pushNotice('info', '已将时间区间指令填入输入框。');
  };

  const canRenderOffline = (() => {
    if (!onRenderOffline || !valid) return false;
    if (offlineCapability === 'single-keep') {
      return mode === 'keep' && segments.length === 1;
    }
    return true;
  })();

  const onOffline = (): void => {
    if (!canRenderOffline || !onRenderOffline) return;
    const ranges: TimeRangeParam[] = segments.map((segment) => ({
      start: segmentStartText(segment),
      end: segmentEndText(segment),
    }));
    const rangesText = ranges.map((range) => `${range.start}-${range.end}`).join(';');
    void onRenderOffline({
      mode,
      ranges,
      rangesText,
      rangesJson: serializeTimeRangesParam(segments),
      prompt,
    });
  };

  const offlineButtonLabel =
    offlineLabel ?? (offlineCapability === 'single-keep' ? '直接离线生成方案' : '生成方案');
  const offlineButtonTitle = canRenderOffline
    ? offlineCapability === 'single-keep'
      ? '直接用无损裁剪预设离线生成方案'
      : '直接按当前模式与区间离线生成无损裁剪/拼接方案（无需 AI）'
    : offlineCapability === 'single-keep'
      ? '仅支持单段「保留指定区间」时直接离线生成方案'
      : validationError ?? '请先修正时间区间';

  return (
    <div
      className="@container space-y-1.5 rounded-lg border border-[var(--morf-border-strong)]/80 bg-[var(--morf-surface-raised)] p-2 text-xs"
      data-testid="time-range-builder"
    >
      {/* Mode segmented toggle + reference duration */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex items-center rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-0.5 text-[11px]"
          role="group"
          aria-label="区间处理方式"
        >
          <button
            type="button"
            onClick={() => setMode('keep')}
            aria-pressed={mode === 'keep'}
            data-testid="time-range-mode-keep"
            className={`rounded px-2.5 py-0.5 font-medium transition-colors ${
              mode === 'keep'
                ? 'bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)] shadow-xs'
                : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
            }`}
          >
            {modeLabels?.keep ?? '保留指定区间'}
          </button>
          <button
            type="button"
            onClick={() => setMode('remove')}
            aria-pressed={mode === 'remove'}
            data-testid="time-range-mode-remove"
            className={`rounded px-2.5 py-0.5 font-medium transition-colors ${
              mode === 'remove'
                ? 'bg-[var(--morf-danger-solid)] text-white shadow-xs'
                : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
            }`}
          >
            {modeLabels?.remove ?? '删除指定区间'}
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {durationSec !== null && Number.isFinite(durationSec) && durationSec > 0 ? (
            <span className="tabular-nums inline-flex items-center gap-1 rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-0.5 text-[10.5px] text-[var(--morf-text-muted)]">
              <Clock size={10.5} aria-hidden />
              参考时长 {formatSecondsToHms(durationSec)}
            </span>
          ) : null}
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="收起时间区间面板"
              title="收起面板"
              className="rounded-md p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
            >
              <X size={13} aria-hidden />
            </button>
          ) : null}
        </div>
      </div>

      {/* Segment rows (scrollable when many rows are added) */}
      <div
        className={`space-y-1.5 ${segments.length > 2 ? 'morf-scroll max-h-[172px] overflow-y-auto pr-0.5' : ''}`}
        data-testid="time-range-rows"
      >
        {segments.map((segment, index) => (
          <div
            key={index}
            className="flex flex-col gap-1.5 rounded-md border border-[var(--morf-border)]/80 bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 @[640px]:flex-row @[640px]:items-center @[640px]:justify-between"
            data-testid={`segment-${index}`}
          >
            <div className="flex items-center justify-between gap-1.5 @[640px]:shrink-0">
              <span className="flex items-center gap-1 text-[10.5px] font-medium text-[var(--morf-text-secondary)]">
                <Scissors size={11} className="text-[var(--morf-accent)]" aria-hidden />
                {segments.length > 1 ? `区间 ${index + 1}` : '区间'}
              </span>
              <div className="flex items-center gap-1 @[640px]:hidden">
                {durationSec !== null && Number.isFinite(durationSec) && durationSec > 0 ? (
                  <button
                    type="button"
                    onClick={() => setSegmentEndToTail(index)}
                    className="rounded border border-[var(--morf-accent)]/35 bg-[var(--morf-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--morf-accent)] transition-colors hover:bg-[var(--morf-accent)] hover:text-[var(--morf-accent-contrast)]"
                    title="将结束时间设为已知片尾时长"
                  >
                    设为片尾
                  </button>
                ) : null}
                {segments.length > 1 ? (
                  <button
                    type="button"
                    onClick={() => removeSegment(index)}
                    className="rounded p-0.5 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-danger)]"
                    aria-label={`移除区间 ${index + 1}`}
                    title="移除该区间"
                    data-testid={`segment-${index}-remove`}
                  >
                    <Trash2 size={11.5} aria-hidden />
                  </button>
                ) : null}
              </div>
            </div>

            <div className="flex flex-col gap-1.5 @[520px]:flex-row @[520px]:items-center @[520px]:gap-4">
              <HmsField
                label="开始时间"
                hours={segment.startH}
                minutes={segment.startM}
                seconds={segment.startS}
                onChange={({ h, m, s }) => updateSegment(index, { startH: h, startM: m, startS: s })}
                testId={`segment-${index}-start`}
              />
              <HmsField
                label="结束时间"
                hours={segment.endH}
                minutes={segment.endM}
                seconds={segment.endS}
                onChange={({ h, m, s }) => updateSegment(index, { endH: h, endM: m, endS: s })}
                testId={`segment-${index}-end`}
              />
            </div>

            <div className="hidden items-center gap-1 @[640px]:flex">
              {durationSec !== null && Number.isFinite(durationSec) && durationSec > 0 ? (
                <button
                  type="button"
                  onClick={() => setSegmentEndToTail(index)}
                  className="rounded border border-[var(--morf-accent)]/35 bg-[var(--morf-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--morf-accent)] transition-colors hover:bg-[var(--morf-accent)] hover:text-[var(--morf-accent-contrast)]"
                  title="将结束时间设为已知片尾时长"
                >
                  设为片尾
                </button>
              ) : null}
              {segments.length > 1 ? (
                <button
                  type="button"
                  onClick={() => removeSegment(index)}
                  className="rounded p-0.5 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-danger)]"
                  aria-label={`移除区间 ${index + 1}`}
                  title="移除该区间"
                  data-testid={`segment-${index}-remove-wide`}
                >
                  <Trash2 size={11.5} aria-hidden />
                </button>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      {/* Live validation error */}
      {validationError ? (
        <p
          role="alert"
          data-testid="time-range-error"
          className="rounded-md border border-[var(--morf-danger)]/40 bg-[var(--morf-danger)]/12 px-2.5 py-1 text-[11px] font-medium text-[var(--morf-danger)]"
        >
          {validationError}
        </p>
      ) : null}

      {/* Non-blocking duration warnings */}
      {warnings.length > 0 ? (
        <ul
          data-testid="time-range-warnings"
          className="space-y-0.5 rounded-md border border-[var(--morf-warning)]/35 bg-[var(--morf-warning)]/10 px-2.5 py-1 text-[10.5px] font-medium leading-snug text-[var(--morf-warning)]"
        >
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}

      {/* Live Chinese instruction preview */}
      <div className="flex flex-col gap-0.5 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1 @[640px]:flex-row @[640px]:items-center @[640px]:gap-2">
        <span className="shrink-0 text-[10px] tracking-wide text-[var(--morf-text-muted)]">指令预览</span>
        <p
          data-testid="time-range-prompt-preview"
          className="min-w-0 font-mono text-[11px] leading-snug break-words text-[var(--morf-text-secondary)] @[640px]:truncate"
          title={prompt}
        >
          {prompt}
        </p>
      </div>

      {/* Primary fill action + secondary add-segment / offline render */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={onFillPrompt}
          disabled={!valid}
          data-testid="time-range-fill-prompt"
          className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--morf-accent-contrast)] shadow-xs transition-colors hover:bg-[var(--morf-accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Wand2 size={12.5} aria-hidden />
          {fillLabel ?? '一键填入输入框'}
        </button>
        {onRenderOffline ? (
          <button
            type="button"
            onClick={onOffline}
            disabled={!canRenderOffline}
            data-testid="time-range-offline"
            className="flex items-center gap-1.5 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)] disabled:cursor-not-allowed disabled:opacity-40"
            title={offlineButtonTitle}
          >
            {offlineButtonLabel}
          </button>
        ) : null}
        <button
          type="button"
          onClick={addSegment}
          disabled={segments.length >= MAX_TIME_RANGE_SEGMENTS}
          data-testid="time-range-add"
          className="ml-auto flex items-center gap-1 rounded-md border border-dashed border-[var(--morf-border-strong)] px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:border-[var(--morf-accent)]/60 hover:bg-[var(--morf-accent-soft)]/50 hover:text-[var(--morf-accent)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Plus size={11} aria-hidden />
          添加区间
        </button>
      </div>
    </div>
  );
}

/** Exported helpers for preset chips / prompt preset defaults. */
export function parseTimeToSegment(value: string): { h: number; m: number; s: number } {
  const total = parseHmsToSeconds(value) ?? 0;
  const whole = Math.max(0, Math.floor(total));
  return {
    h: Math.min(99, Math.floor(whole / 3600)),
    m: Math.min(59, Math.floor((whole % 3600) / 60)),
    s: Math.min(59, whole % 60),
  };
}

/** Parse a single `HH:MM:SS` range text into a segment row (null when invalid). */
export function segmentFromRangeText(start: string, end: string): TimeRangeSegment | null {
  const startSeconds = parseHmsToSeconds(start);
  const endSeconds = parseHmsToSeconds(end);
  if (startSeconds === null || endSeconds === null) return null;
  return segmentFromSeconds(startSeconds, endSeconds);
}
