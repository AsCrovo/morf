import { Cpu, Scissors, Send, Sparkles, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { PresetTemplate } from '../../../shared/channels';

import { renderPromptTemplate } from '../lib/format';
import { defaultTimeRangeSegment } from '../lib/time-range';
import { useMorfStore } from '../store/useMorfStore';
import { TimeRangeBuilder, type TimeRangeFillParams } from './TimeRangeBuilder';

interface ScenarioChip {
  label: string;
  prompt: string;
}

const SCENARIO_CHIPS: ScenarioChip[] = [
  {
    label: '转剪辑兼容 MP4',
    prompt: '转换为适合剪辑软件和播放器兼容的 8-bit H.264 + AAC MP4（保留原始分辨率与帧率）',
  },
  {
    label: '硬件加速压缩',
    prompt: '使用本机硬件编码器高画质压缩体积，尽量保持清晰度并写入 faststart',
  },
  {
    label: '提取全部字幕',
    prompt: '无损提取视频中的全部内置字幕轨道为 SRT 文件',
  },
  {
    label: '转高画质 GIF',
    prompt: '生成高画质调色板 GIF 动图（宽度 640px，15 FPS，循环播放）',
  },
];

export function PromptConsole(): React.JSX.Element {
  const userPrompt = useMorfStore((state) => state.prompt.userPrompt);
  const isPlanning = useMorfStore((state) => state.prompt.isPlanning);
  const planError = useMorfStore((state) => state.prompt.planError);
  const fileCount = useMorfStore((state) => state.media.files.length);
  const mediaFiles = useMorfStore((state) => state.media.files);
  const config = useMorfStore((state) => state.settings.config);
  const hardware = useMorfStore((state) => state.environment.hardware);
  const setUserPrompt = useMorfStore((state) => state.setUserPrompt);
  const generatePlan = useMorfStore((state) => state.generatePlan);
  const cancelPlanGeneration = useMorfStore((state) => state.cancelPlanGeneration);
  const updateSettings = useMorfStore((state) => state.updateSettings);
  const promptFocusRequest = useMorfStore((state) => state.ui.promptFocusRequest);
  const presets = useMorfStore((state) => state.presets.presets);
  const openPresetEditor = useMorfStore((state) => state.openPresetEditor);
  const setPresetsOpen = useMorfStore((state) => state.setPresetsOpen);
  const requestPromptFocus = useMorfStore((state) => state.requestPromptFocus);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [rangeOpen, setRangeOpen] = useState(false);
  const [rangeMode, setRangeMode] = useState<'keep' | 'remove'>('keep');
  const [rangeSession, setRangeSession] = useState(0);
  const canSubmit = userPrompt.trim().length > 0 && fileCount > 0 && !isPlanning;

  const useHw = config?.useHardwareAccel ?? true;
  const executionMode = config?.executionMode ?? 'confirm';
  const hasWorkingHw = (hardware?.workingEncoders.length ?? 0) > 0;
  const preferredEncoder = hardware?.preferredH264Encoder;

  // Known duration of the first loaded media file (reference hint + 设为片尾).
  const durationSec = useMemo(() => {
    const first = mediaFiles[0];
    if (!first) return null;
    return first.durationSec !== null && Number.isFinite(first.durationSec) && first.durationSec > 0
      ? first.durationSec
      : null;
  }, [mediaFiles]);

  // User-created natural-language prompt presets become quick chips.
  const promptPresets: PresetTemplate[] = useMemo(
    () =>
      presets.filter(
        (preset) =>
          preset.kind === 'prompt' &&
          !preset.id.startsWith('remove-time-range') &&
          !preset.id.startsWith('multi-time-range'),
      ),
    [presets],
  );

  // The deterministic multi-range preset is also offered as a quick chip so the
  // builder opens in keep mode with 1 default row (00:00:00–00:00:10).
  const multiRangePreset = useMemo(
    () => presets.find((preset) => preset.id === 'multi-time-range-concat') ?? null,
    [presets],
  );

  // Keep the builder's default row in sync with the loaded media duration
  // until the user edits it (initialSegments is read once on mount, so the
  // panel is keyed by the mode + default row).

  // Focus the textarea whenever a caller requests it (TimeRangeBuilder fill,
  // presets drawer fill, …).
  useEffect(() => {
    if (promptFocusRequest === 0) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    const length = textarea.value.length;
    try {
      textarea.setSelectionRange(length, length);
    } catch {
      // Ignore selection errors on non-standard input types.
    }
  }, [promptFocusRequest]);

  const applyChip = (promptText: string): void => {
    setUserPrompt(promptText);
    requestPromptFocus();
  };

  const applyPromptPreset = (preset: PresetTemplate): void => {
    const template = preset.promptTemplate ?? '';
    if (template.trim().length === 0) return;
    setUserPrompt(renderPromptTemplate(template, preset, {}));
    requestPromptFocus();
  };

  const openRangeBuilder = (nextMode: 'keep' | 'remove' = 'keep'): void => {
    setRangeMode(nextMode);
    setRangeOpen(true);
    setRangeSession((value) => value + 1);
  };

  const onRangeFilled = (params: TimeRangeFillParams): void => {
    setRangeOpen(false);
    // Keep the multi-range preset params in sync when it is the selected
    // preset so opening the drawer afterwards shows the same rows.
    const store = useMorfStore.getState();
    if (
      store.presets.selectedPresetId === 'multi-time-range-concat' ||
      store.presets.selectedPresetId === multiRangePreset?.id
    ) {
      store.setPresetParam('mode', params.mode);
      store.setPresetParam('ranges', params.rangesJson);
    }
  };

  return (
    <section
      className="morf-card flex shrink-0 flex-col gap-1.5 rounded-xl p-2.5"
      data-testid="prompt-console"
    >
      {/* Header row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--morf-accent-soft)] text-[var(--morf-accent)]">
            <Sparkles size={12.5} aria-hidden />
          </span>
          <h2 className="shrink-0 whitespace-nowrap text-xs font-semibold tracking-wide text-[var(--morf-text)]">
            AI 指令台
          </h2>
          <span className="hidden truncate text-[11px] text-[var(--morf-text-muted)] xl:inline">
            用自然语言描述处理需求，自动生成安全受控的 FFmpeg 方案
          </span>
        </div>

        {/* Inline HW accel toggle + Execution mode segmented control */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={useHw}
            onClick={() => void updateSettings({ useHardwareAccel: !useHw })}
            title={
              hasWorkingHw
                ? `优先使用本机已验证硬件编码器（${preferredEncoder}）`
                : '当前环境未检测到可用硬件编码器，开启后将在可用时优先使用'
            }
            className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
              useHw
                ? 'border-[var(--morf-accent)]/40 bg-[var(--morf-accent-soft)] text-[var(--morf-accent)]'
                : 'border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
            }`}
          >
            <Cpu size={11.5} aria-hidden />
            <span>硬件加速</span>
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                useHw
                  ? hasWorkingHw
                    ? 'bg-[var(--morf-success)]'
                    : 'bg-[var(--morf-accent)]'
                  : 'bg-[var(--morf-text-muted)]/50'
              }`}
              aria-hidden
            />
          </button>

          <div
            className="flex items-center rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-0.5 text-[11px]"
            role="group"
            aria-label="方案执行方式"
          >
            <button
              type="button"
              onClick={() => void updateSettings({ executionMode: 'confirm' })}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                executionMode === 'confirm'
                  ? 'bg-[var(--morf-surface)] text-[var(--morf-text)] shadow-xs'
                  : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
              }`}
            >
              执行前确认
            </button>
            <button
              type="button"
              onClick={() => void updateSettings({ executionMode: 'auto' })}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                executionMode === 'auto'
                  ? 'bg-[var(--morf-surface)] text-[var(--morf-text)] shadow-xs'
                  : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
              }`}
            >
              自动执行
            </button>
          </div>
        </div>
      </div>

      {/* Composer row */}
      <div className="flex items-stretch gap-2">
        <div className="relative flex-1">
          <textarea
            ref={textareaRef}
            value={userPrompt}
            onChange={(event) => setUserPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && canSubmit) {
                event.preventDefault();
                void generatePlan();
              }
            }}
            rows={2}
            placeholder="例如：把左侧 4K HDR 素材转为剪辑兼容的 1080p H.264 MP4，保留立体声 AAC 音轨…"
            className="morf-scroll min-h-[48px] w-full resize-none rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-3 py-1.5 pr-20 text-[13px] leading-relaxed text-[var(--morf-text)] transition-colors outline-none placeholder:text-[var(--morf-text-muted)] focus:border-[var(--morf-accent)]"
            aria-label="处理指令"
          />
          <span className="pointer-events-none absolute right-2.5 bottom-2 rounded border border-[var(--morf-border)] bg-[var(--morf-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--morf-text-muted)]">
            Ctrl+Enter
          </span>
        </div>

        {isPlanning ? (
          <button
            type="button"
            onClick={() => void cancelPlanGeneration()}
            className="flex w-[116px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--morf-danger-solid)] px-3 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[var(--morf-danger-solid-hover)]"
            title="中止本次方案生成（保留已输入的指令）"
            data-testid="prompt-cancel-plan"
          >
            <Square size={11.5} fill="currentColor" aria-hidden />
            <span>中止生成</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void generatePlan()}
            disabled={!canSubmit}
            className="flex w-[116px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--morf-accent)] px-3 text-xs font-semibold text-[var(--morf-accent-contrast)] shadow-xs transition-colors hover:bg-[var(--morf-accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
            title="生成 FFmpeg 执行方案 (Ctrl+Enter)"
            data-testid="prompt-generate-plan"
          >
            <Send size={13} aria-hidden />
            <span>{executionMode === 'auto' ? '规划并执行' : '生成方案'}</span>
          </button>
        )}
      </div>

      {/* Quick scenario chips + custom prompt presets + range builder trigger */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10.5px] text-[var(--morf-text-muted)]">快捷场景：</span>
        {SCENARIO_CHIPS.map((chip) => (
          <button
            key={chip.label}
            type="button"
            onClick={() => applyChip(chip.prompt)}
            className="rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2.5 py-0.5 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:border-[var(--morf-accent)]/50 hover:bg-[var(--morf-accent-soft)] hover:text-[var(--morf-accent)]"
          >
            {chip.label}
          </button>
        ))}

        {/* Interactive H:M:S range builder trigger (replaces static trim chip) */}
        <button
          type="button"
          onClick={() => {
            if (rangeOpen) {
              setRangeOpen(false);
            } else {
              openRangeBuilder('keep');
            }
          }}
          aria-expanded={rangeOpen}
          className={`flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
            rangeOpen
              ? 'border-[var(--morf-accent)] bg-[var(--morf-accent-soft)] text-[var(--morf-accent)]'
              : 'border-[var(--morf-accent)]/40 bg-[var(--morf-surface-raised)] text-[var(--morf-accent)] hover:bg-[var(--morf-accent-soft)]'
          }`}
          title="使用 H:M:S 数值输入面板设置保留 / 删除区间（支持多个区间）"
          data-testid="time-range-chip"
        >
          <Scissors size={11} aria-hidden />
          <span>保留/删除指定区间</span>
        </button>

        {/* Deterministic multi-range preset quick chip */}
        {multiRangePreset ? (
          <button
            type="button"
            onClick={() => openRangeBuilder('keep')}
            title={multiRangePreset.description || '一次填写多个保留 / 删除区间并无损拼接'}
            className="flex max-w-[200px] items-center gap-1 truncate rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2.5 py-0.5 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:border-[var(--morf-accent)]/50 hover:bg-[var(--morf-accent-soft)] hover:text-[var(--morf-accent)]"
            data-testid="multi-range-preset-chip"
          >
            <Scissors size={11} aria-hidden />
            <span className="truncate">{multiRangePreset.name}</span>
          </button>
        ) : null}

        {/* User-created prompt presets as quick chips */}
        {promptPresets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            onClick={() => applyPromptPreset(preset)}
            title={preset.description || preset.promptTemplate || preset.name}
            className="max-w-[180px] truncate rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2.5 py-0.5 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:border-[var(--morf-accent)]/50 hover:bg-[var(--morf-accent-soft)] hover:text-[var(--morf-accent)]"
          >
            {preset.name}
          </button>
        ))}

        <button
          type="button"
          onClick={() => openPresetEditor('create', {
            version: 'morf-preset-v1',
            id: `custom-${Date.now().toString(36)}`,
            name: '',
            description: '',
            category: 'custom',
            mode: 'per_file',
            outputExt: 'mp4',
            outputSuffix: '_custom',
            argvTemplate: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
            parameters: [],
            kind: 'prompt',
            promptTemplate: '',
          })}
          className="rounded-full border border-dashed border-[var(--morf-border-strong)] px-2.5 py-0.5 text-[11px] text-[var(--morf-text-muted)] transition-colors hover:border-[var(--morf-accent)]/50 hover:text-[var(--morf-accent)]"
          title="新建自定义预设并打开预设库编辑器"
          data-testid="new-custom-preset-chip"
        >
          + 自定义预设
        </button>

        {fileCount === 0 ? (
          <span className="ml-auto text-[11px] text-[var(--morf-warning)]">
            请先在左侧媒体池添加文件
          </span>
        ) : null}
      </div>

      {/* Inline TimeRangeBuilder panel (defaults to keep mode + 00:00:00 start) */}
      {rangeOpen ? (
        <TimeRangeBuilder
          key={`${rangeMode}-${rangeSession}-${durationSec ?? 'unknown'}`}
          initialMode={rangeMode}
          initialSegments={[defaultTimeRangeSegment(durationSec)]}
          durationSec={durationSec}
          onFilled={onRangeFilled}
          onClose={() => setRangeOpen(false)}
        />
      ) : null}

      {planError ? (
        <div className="rounded-lg border border-[var(--morf-danger)]/35 bg-[var(--morf-danger)]/10 px-3 py-1.5 text-xs text-[var(--morf-danger)]">
          {planError}
        </div>
      ) : null}
    </section>
  );
}
