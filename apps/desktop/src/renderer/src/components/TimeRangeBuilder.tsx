import { Clock, Plus, Scissors, Trash2, Wand2, X } from 'lucide-react';
import { useMemo, useState } from 'react';

import { formatSecondsToHms, parseHmsToSeconds } from '../lib/format';
import {
  buildTimeRangePrompt,
  defaultTimeRangeSegment,
  DEFAULT_TIME_RANGE_MODE,
  segmentEndSeconds,
  segmentEndText,
  segmentFromSeconds,
  segmentStartSeconds,
  segmentStartText,
  validateTimeRangeSegments,
  type TimeRangeMode,
  type TimeRangeSegment,
} from '../lib/time-range';
import { useMorfStore } from '../store/useMorfStore';

export type { TimeRangeMode, TimeRangeSegment };

export interface TimeRangeBuilderProps {
  /** Initial mode when mounted. */
  initialMode?: TimeRangeMode;
  /** Known media duration in seconds (shows reference hint + 设为片尾). */
  durationSec?: number | null;
  /** Optional handler for `直接离线生成方案` (lossless-trim single segment keep). */
  onRenderOffline?: (params: { start: string; end: string }) => void | Promise<void>;
  /** Called after `一键填入输入框` writes the prompt (before focus). */
  onFilled?: () => void;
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
  durationSec = null,
  onRenderOffline,
  onFilled,
  onClose,
}: TimeRangeBuilderProps): React.JSX.Element {
  const setUserPrompt = useMorfStore((state) => state.setUserPrompt);
  const requestPromptFocus = useMorfStore((state) => state.requestPromptFocus);
  const pushNotice = useMorfStore((state) => state.pushNotice);

  const [mode, setMode] = useState<TimeRangeMode>(initialMode);
  const [segments, setSegments] = useState<TimeRangeSegment[]>(() => [defaultTimeRangeSegment(durationSec)]);

  const validationError = useMemo(() => validateTimeRangeSegments(segments), [segments]);
  const prompt = useMemo(() => buildTimeRangePrompt(mode, segments), [mode, segments]);
  const valid = validationError === null;

  const updateSegment = (index: number, patch: Partial<TimeRangeSegment>): void => {
    setSegments((prev) => prev.map((segment, i) => (i === index ? { ...segment, ...patch } : segment)));
  };

  const addSegment = (): void => {
    setSegments((prev) => {
      const last = prev[prev.length - 1] ?? defaultTimeRangeSegment(durationSec);
      const lastEnd = segmentEndSeconds(last);
      const nextStart = Math.min(lastEnd + 60, 99 * 3600 + 59 * 60 + 59);
      const nextEnd = Math.max(nextStart + 60, nextStart + 60);
      return [...prev, segmentFromSeconds(nextStart, nextEnd)];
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
    onFilled?.();
    // Wait one frame so the textarea (potentially re-mounted) receives focus.
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => requestPromptFocus());
    } else {
      requestPromptFocus();
    }
    pushNotice('info', '已将时间区间指令填入输入框。');
  };

  const onOffline = (): void => {
    if (!valid || !onRenderOffline) return;
    const only = segments[0];
    if (!only) return;
    void onRenderOffline({ start: segmentStartText(only), end: segmentEndText(only) });
  };

  const canRenderOffline = Boolean(onRenderOffline) && mode === 'keep' && segments.length === 1 && valid;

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
            className={`rounded px-2.5 py-0.5 font-medium transition-colors ${
              mode === 'keep'
                ? 'bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)] shadow-xs'
                : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
            }`}
          >
            保留指定区间
          </button>
          <button
            type="button"
            onClick={() => setMode('remove')}
            aria-pressed={mode === 'remove'}
            className={`rounded px-2.5 py-0.5 font-medium transition-colors ${
              mode === 'remove'
                ? 'bg-[var(--morf-danger-solid)] text-white shadow-xs'
                : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
            }`}
          >
            删除指定区间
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

      {/* Segment rows */}
      <div className="space-y-1.5">
        {segments.map((segment, index) => (
          <div
            key={index}
            className="flex flex-col gap-1.5 rounded-md border border-[var(--morf-border)]/80 bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 @[640px]:flex-row @[640px]:items-center @[640px]:justify-between"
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
                >
                  <Trash2 size={11.5} aria-hidden />
                </button>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      {/* Live validation warning */}
      {validationError ? (
        <p
          role="alert"
          className="rounded-md border border-[var(--morf-danger)]/40 bg-[var(--morf-danger)]/12 px-2.5 py-1 text-[11px] font-medium text-[var(--morf-danger)]"
        >
          {validationError}
        </p>
      ) : null}

      {/* Live Chinese instruction preview */}
      <div className="flex flex-col gap-0.5 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1 @[640px]:flex-row @[640px]:items-center @[640px]:gap-2">
        <span className="shrink-0 text-[10px] tracking-wide text-[var(--morf-text-muted)]">指令预览</span>
        <p className="min-w-0 font-mono text-[11px] leading-snug break-words text-[var(--morf-text-secondary)] @[640px]:truncate" title={prompt}>
          {prompt}
        </p>
      </div>

      {/* Primary fill action + secondary add-segment / offline render */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={onFillPrompt}
          disabled={!valid}
          className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--morf-accent-contrast)] shadow-xs transition-colors hover:bg-[var(--morf-accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Wand2 size={12.5} aria-hidden />
          一键填入输入框
        </button>
        {onRenderOffline ? (
          <button
            type="button"
            onClick={onOffline}
            disabled={!canRenderOffline}
            className="flex items-center gap-1.5 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)] disabled:cursor-not-allowed disabled:opacity-40"
            title={
              canRenderOffline
                ? '直接用无损裁剪预设离线生成方案'
                : '仅支持单段「保留指定区间」时直接离线生成方案'
            }
          >
            直接离线生成方案
          </button>
        ) : null}
        <button
          type="button"
          onClick={addSegment}
          className="ml-auto flex items-center gap-1 rounded-md border border-dashed border-[var(--morf-border-strong)] px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:border-[var(--morf-accent)]/60 hover:bg-[var(--morf-accent-soft)]/50 hover:text-[var(--morf-accent)]"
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
