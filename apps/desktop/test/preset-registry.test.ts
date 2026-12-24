import { describe, expect, it } from 'vitest';

import {
  SCENARIO_CHIPS,
  createEmptyCustomPresetDraft,
  createPresetDraftFromPlan,
  defaultEditorDraft,
  defaultPresetParams,
  editorDraftFromPreset,
  formatPresetPrompt,
  getPresetUiSpec,
  getQuickMultiRangePreset,
  getQuickPromptPresets,
  isEditorDraftValid,
  isMultiRangePreset,
  isTimeRangePreset,
  isTimeRangeSyncTarget,
  presetFromEditorDraft,
  presetNeedsDurations,
} from '../src/renderer/src/presets';
import type { ExecutionPlan, PresetTemplate } from '../src/shared/channels';

const losslessTrim: PresetTemplate = {
  version: 'morf-preset-v1',
  id: 'lossless-trim',
  name: '保留指定区间（无损裁剪）',
  description: 'desc',
  category: 'trim',
  mode: 'per_file',
  outputExt: 'mp4',
  argvTemplate: ['-ss', '{{start}}', '-i', '{{INPUT_0}}', '-to', '{{end}}', '-c', 'copy', '{{OUTPUT}}'],
  parameters: [
    { key: 'start', label: '开始时间', type: 'string', defaultValue: '00:00:00' },
    { key: 'end', label: '结束时间', type: 'string', defaultValue: '00:00:05' },
  ],
  kind: 'command',
  promptTemplate: '保留视频 {{start}} 到 {{end}} 之间的片段，优先不重编码无损导出',
};

const removeRange: PresetTemplate = {
  version: 'morf-preset-v1',
  id: 'remove-time-range',
  name: '删除指定区间（无损去片并拼接）',
  description: 'desc',
  category: 'trim',
  mode: 'per_file',
  outputExt: 'mp4',
  argvTemplate: [],
  parameters: [
    { key: 'start', label: '开始时间', type: 'string', defaultValue: '00:00:00' },
    { key: 'end', label: '结束时间', type: 'string', defaultValue: '00:00:10' },
  ],
  kind: 'prompt',
  promptTemplate: '把 {{start}}-{{end}} 的部分删去，其余部分拼接起来，优先不重编码无损导出',
};

const multiRange: PresetTemplate = {
  version: 'morf-preset-v1',
  id: 'multi-time-range-concat',
  name: '保留/删除多个指定区间并拼接',
  description: 'desc',
  category: 'trim',
  mode: 'per_file',
  outputExt: 'mp4',
  outputSuffix: '_edited',
  argvTemplate: [],
  parameters: [
    { key: 'mode', label: '处理方式', type: 'select', defaultValue: 'keep', options: ['keep', 'remove'] },
    {
      key: 'ranges',
      label: '区间',
      type: 'string',
      defaultValue: '[{"start":"00:00:00","end":"00:00:10"}]',
    },
  ],
  kind: 'multi-range',
  promptTemplate: '保留视频 {{ranges}} 中的区间，优先不重编码无损导出',
};

const customPrompt: PresetTemplate = {
  version: 'morf-preset-v1',
  id: 'custom-compress',
  name: '压缩到指定大小',
  description: 'desc',
  category: 'custom',
  mode: 'per_file',
  outputExt: '',
  argvTemplate: [],
  parameters: [{ key: 'target', label: '目标', type: 'string', defaultValue: '50MB' }],
  kind: 'prompt',
  promptTemplate: '把视频压缩到 {{target}} 以内',
};

describe('frontend preset registry', () => {
  it('resolves UI specs and quick chip groupings without hardcoded consumer checks', () => {
    expect(SCENARIO_CHIPS.length).toBeGreaterThanOrEqual(4);
    expect(getPresetUiSpec(losslessTrim).editor).toBe('single-time-range');
    expect(getPresetUiSpec(removeRange).editor).toBe('single-time-range');
    expect(getPresetUiSpec(removeRange).defaultTimeRangeMode).toBe('remove');
    expect(isMultiRangePreset(multiRange)).toBe(true);
    expect(isTimeRangePreset(multiRange)).toBe(true);
    expect(isTimeRangePreset(customPrompt)).toBe(false);
    expect(presetNeedsDurations(multiRange)).toBe(true);
    expect(presetNeedsDurations(losslessTrim)).toBe(false);
    expect(isTimeRangeSyncTarget(multiRange)).toBe(true);
    expect(isTimeRangeSyncTarget(losslessTrim)).toBe(false);

    const all = [losslessTrim, removeRange, multiRange, customPrompt];
    expect(getQuickPromptPresets(all).map((p) => p.id)).toEqual(['custom-compress']);
    expect(getQuickMultiRangePreset(all)?.id).toBe('multi-time-range-concat');
  });

  it('formats prompts and defaults consistently across preset kinds', () => {
    expect(defaultPresetParams(losslessTrim)).toEqual({
      start: '00:00:00',
      end: '00:00:05',
    });
    expect(formatPresetPrompt(customPrompt, {})).toBe('把视频压缩到 50MB 以内');
    expect(formatPresetPrompt(customPrompt, { target: '20MB' })).toBe('把视频压缩到 20MB 以内');
    expect(
      formatPresetPrompt(multiRange, {
        mode: 'remove',
        ranges: '[{"start":"00:00:10","end":"00:00:20"},{"start":"00:00:40","end":"00:00:50"}]',
      }),
    ).toBe('删除以下多个区间，将剩余部分按顺序无损拼接：00:00:10-00:00:20、00:00:40-00:00:50');
  });

  it('creates custom drafts and round-trips editor form state', () => {
    const empty = createEmptyCustomPresetDraft('prompt');
    expect(empty.version).toBe('morf-preset-v1');
    expect(empty.kind).toBe('prompt');

    const plan: ExecutionPlan = {
      mode: 'per_file',
      summary: '摘要',
      warnings: [],
      usedHardwareAccel: null,
      jobs: [
        {
          id: 'j1',
          title: '转码任务',
          inputIndices: [0],
          outputFileName: 'out.mp4',
          outputExt: 'mp4',
          argv: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
          riskLevel: 'safe',
          explanation: '说明',
        },
      ],
    };
    const fromPlan = createPresetDraftFromPlan(plan, plan.jobs[0]!);
    expect(fromPlan.kind).toBe('command');
    expect(fromPlan.name).toBe('转码任务');
    expect(fromPlan.outputExt).toBe('mp4');

    const blankDraft = defaultEditorDraft();
    expect(isEditorDraftValid(blankDraft)).toBe(false);
    const roundtripped = presetFromEditorDraft(editorDraftFromPreset(customPrompt));
    expect(roundtripped.id).toBe(customPrompt.id);
    expect(roundtripped.promptTemplate).toBe(customPrompt.promptTemplate);
    expect(roundtripped.parameters).toEqual(customPrompt.parameters);
  });
});
