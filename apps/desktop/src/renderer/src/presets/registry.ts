import type { ExecutionPlan, JobSpec, PresetKind, PresetTemplate } from '../../../shared/channels';
import { renderPromptTemplate } from '../lib/format';
import {
  buildTimeRangePrompt,
  defaultTimeRangeSegment,
  parseTimeRangeModeParam,
  parseTimeRangesParam,
  type TimeRangeMode,
} from './time-range';

export interface ScenarioChip {
  label: string;
  prompt: string;
}

/** Quick scenario chips displayed in PromptConsole above the composer. */
export const SCENARIO_CHIPS: ScenarioChip[] = [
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

export type PresetEditorType = 'standard' | 'single-time-range' | 'multi-time-range';

export interface PresetUiSpec {
  editor: PresetEditorType;
  badgeLabel: string | null;
  badgeTone: 'cyan' | 'accent' | null;
  hint: string | null;
  defaultTimeRangeMode: TimeRangeMode;
  offlineCapability: 'single-keep' | 'multi';
  offlineLabel?: string;
  fillLabel?: string;
  modeLabels?: { keep: string; remove: string };
  /** Whether the preset should be hidden from dynamic quick prompt chips. */
  hideFromQuickPromptChips: boolean;
  /** Whether this preset is surfaced as the quick multi-range chip in PromptConsole. */
  isQuickMultiRangePreset: boolean;
  /** Whether offline rendering requires per-input media durations. */
  needsDurations: boolean;
  /** Whether this preset syncs its stored params when TimeRangeBuilder fills PromptConsole. */
  syncsWithTimeRangeBuilder: boolean;
}

const STANDARD_COMMAND_UI: PresetUiSpec = {
  editor: 'standard',
  badgeLabel: null,
  badgeTone: null,
  hint: null,
  defaultTimeRangeMode: 'keep',
  offlineCapability: 'single-keep',
  hideFromQuickPromptChips: false,
  isQuickMultiRangePreset: false,
  needsDurations: false,
  syncsWithTimeRangeBuilder: false,
};

const STANDARD_PROMPT_UI: PresetUiSpec = {
  editor: 'standard',
  badgeLabel: '自然语言指令',
  badgeTone: 'cyan',
  hint: null,
  defaultTimeRangeMode: 'keep',
  offlineCapability: 'single-keep',
  hideFromQuickPromptChips: false,
  isQuickMultiRangePreset: false,
  needsDurations: false,
  syncsWithTimeRangeBuilder: false,
};

const MULTI_RANGE_UI: PresetUiSpec = {
  editor: 'multi-time-range',
  badgeLabel: '多区间拼接',
  badgeTone: 'accent',
  hint: '填写一个或多个区间后，点击「生成方案」会离线直接生成无损裁剪 / 拼接任务链（无需 AI）；点击「填入指令台」则把中文指令填入指令台，可继续补充 AI 自定义要求。',
  defaultTimeRangeMode: 'keep',
  offlineCapability: 'multi',
  offlineLabel: '生成方案',
  fillLabel: '填入指令台',
  modeLabels: { keep: '保留区间', remove: '删除区间' },
  hideFromQuickPromptChips: true,
  isQuickMultiRangePreset: true,
  needsDurations: true,
  syncsWithTimeRangeBuilder: true,
};

/** Per-ID overrides for built-in presets with custom UI extensions. */
const PRESET_UI_BY_ID: Record<string, PresetUiSpec> = {
  'lossless-trim': {
    editor: 'single-time-range',
    badgeLabel: null,
    badgeTone: null,
    hint: null,
    defaultTimeRangeMode: 'keep',
    offlineCapability: 'single-keep',
    hideFromQuickPromptChips: false,
    isQuickMultiRangePreset: false,
    needsDurations: false,
    syncsWithTimeRangeBuilder: false,
  },
  'remove-time-range': {
    editor: 'single-time-range',
    badgeLabel: '自然语言指令',
    badgeTone: 'cyan',
    hint: null,
    defaultTimeRangeMode: 'remove',
    offlineCapability: 'single-keep',
    hideFromQuickPromptChips: true,
    isQuickMultiRangePreset: false,
    needsDurations: false,
    syncsWithTimeRangeBuilder: false,
  },
  'multi-time-range-concat': MULTI_RANGE_UI,
};

/** Resolve the effective UI specification for any built-in or custom preset. */
export function getPresetUiSpec(preset: PresetTemplate): PresetUiSpec {
  const override = PRESET_UI_BY_ID[preset.id];
  if (override) return override;
  if (preset.kind === 'multi-range') return MULTI_RANGE_UI;
  if (preset.kind === 'prompt') return STANDARD_PROMPT_UI;
  return STANDARD_COMMAND_UI;
}

export function isTimeRangePreset(preset: PresetTemplate): boolean {
  return getPresetUiSpec(preset).editor !== 'standard';
}

export function isMultiRangePreset(preset: PresetTemplate): boolean {
  return getPresetUiSpec(preset).editor === 'multi-time-range';
}

export function presetNeedsDurations(preset: PresetTemplate): boolean {
  return getPresetUiSpec(preset).needsDurations;
}

export function isTimeRangeSyncTarget(preset: PresetTemplate | undefined): boolean {
  if (!preset) return false;
  return getPresetUiSpec(preset).syncsWithTimeRangeBuilder;
}

/** User-created prompt presets shown as quick chips in PromptConsole. */
export function getQuickPromptPresets(presets: PresetTemplate[]): PresetTemplate[] {
  return presets.filter((preset) => {
    if (preset.kind !== 'prompt') return false;
    if (getPresetUiSpec(preset).hideFromQuickPromptChips) return false;
    return !preset.id.startsWith('remove-time-range') && !preset.id.startsWith('multi-time-range');
  });
}

/** Quick multi-range preset chip shown in PromptConsole. */
export function getQuickMultiRangePreset(presets: PresetTemplate[]): PresetTemplate | null {
  return presets.find((preset) => getPresetUiSpec(preset).isQuickMultiRangePreset) ?? null;
}

/** Compute default parameter values dictionary for a preset. */
export function defaultPresetParams(preset: PresetTemplate): Record<string, string | number> {
  const params: Record<string, string | number> = {};
  for (const parameter of preset.parameters) {
    params[parameter.key] = parameter.defaultValue;
  }
  return params;
}

/**
 * Render the natural-language prompt string for any prompt-capable preset
 * (handles `multi-range` presets and `promptTemplate` presets uniformly).
 */
export function formatPresetPrompt(
  preset: PresetTemplate,
  paramValues: Record<string, string | number>,
): string | null {
  if (preset.kind === 'multi-range') {
    const mode = parseTimeRangeModeParam(paramValues['mode'] ?? 'keep');
    const segments =
      parseTimeRangesParam(paramValues['ranges']) ?? [defaultTimeRangeSegment()];
    return buildTimeRangePrompt(mode, segments);
  }
  const template = preset.promptTemplate ?? '';
  if (template.trim().length === 0) return null;
  return renderPromptTemplate(template, preset, paramValues);
}

/** Build a blank custom preset draft for the "新建自定义预设" flow. */
export function createEmptyCustomPresetDraft(kind: PresetKind = 'prompt'): PresetTemplate {
  return {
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
    kind,
    promptTemplate: '',
  };
}

/** Build a pre-filled command preset draft from an existing execution plan job. */
export function createPresetDraftFromPlan(plan: ExecutionPlan, job: JobSpec): PresetTemplate {
  return {
    version: 'morf-preset-v1',
    id: `custom-${Date.now().toString(36)}`,
    name: job.title || '自定义预设',
    description: plan.summary || job.explanation || job.title,
    category: 'custom',
    mode: plan.mode,
    outputExt: job.outputExt,
    outputSuffix: '_custom',
    argvTemplate:
      job.argv.length > 0 ? job.argv : ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
    parameters: [],
    kind: 'command',
  };
}
