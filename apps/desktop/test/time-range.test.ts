import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  formatHms,
  formatSecondsToHms,
  parseHmsToSeconds,
  renderPromptTemplate,
} from '../src/renderer/src/lib/format';
import {
  buildTimeRangePrompt,
  defaultTimeRangeSegment,
  DEFAULT_TIME_RANGE_END_SECONDS,
  DEFAULT_TIME_RANGE_MODE,
  MAX_TIME_RANGE_SEGMENTS,
  nextTimeRangeSegment,
  parseTimeRangeModeParam,
  parseTimeRangesParam,
  segmentEndText,
  segmentFromSeconds,
  segmentRangeText,
  segmentStartSeconds,
  segmentStartText,
  serializeTimeRangesParam,
  timeRangeWarnings,
  validateTimeRangeSegments,
  validateTimeRangeState,
} from '../src/renderer/src/lib/time-range';
import { TimeRangeBuilder } from '../src/renderer/src/components/TimeRangeBuilder';
import type { PresetTemplate } from '../src/shared/channels';

describe('H:M:S range helpers', () => {
  it('formats zero-padded HH:MM:SS', () => {
    expect(formatHms(0, 1, 20)).toBe('00:01:20');
    expect(formatHms(1, 9, 0)).toBe('01:09:00');
    expect(formatHms(2, 0, 18)).toBe('02:00:18');
    expect(formatSecondsToHms(7218)).toBe('02:00:18');
    expect(formatSecondsToHms(null)).toBe('00:00:00');
  });

  it('parses HH:MM:SS, MM:SS and plain seconds', () => {
    expect(parseHmsToSeconds('01:09:00')).toBe(4140);
    expect(parseHmsToSeconds('1:23:39')).toBe(5019);
    expect(parseHmsToSeconds('02:30')).toBe(150);
    expect(parseHmsToSeconds('90')).toBe(90);
    expect(parseHmsToSeconds('')).toBeNull();
    expect(parseHmsToSeconds('not a time')).toBeNull();
  });

  it('builds segment structs from total seconds', () => {
    expect(segmentFromSeconds(80, 225)).toEqual({
      startH: 0,
      startM: 1,
      startS: 20,
      endH: 0,
      endM: 3,
      endS: 45,
    });
  });

  it('defaults to keep mode with a valid 00:00:00 start time and 00:00:10 end time', () => {
    expect(DEFAULT_TIME_RANGE_MODE).toBe('keep');
    expect(DEFAULT_TIME_RANGE_END_SECONDS).toBe(10);

    const segment = defaultTimeRangeSegment();
    expect(segment.startH).toBe(0);
    expect(segment.startM).toBe(0);
    expect(segment.startS).toBe(0);
    expect(segmentStartText(segment)).toBe('00:00:00');
    expect(segmentEndText(segment)).toBe('00:00:10');
    expect(segmentStartSeconds(segment)).toBe(0);
    expect(validateTimeRangeSegments([segment])).toBeNull();
    expect(validateTimeRangeSegments([segment], { mode: 'keep' })).toBeNull();

    // The default prompt is the keep-mode prompt for 00:00:00-00:00:10.
    expect(buildTimeRangePrompt(DEFAULT_TIME_RANGE_MODE, [segment])).toBe(
      '保留视频 00:00:00 到 00:00:10 之间的片段，优先不重编码无损导出',
    );
  });

  it('clamps the default end time to shorter media durations', () => {
    const short = defaultTimeRangeSegment(5);
    expect(segmentStartText(short)).toBe('00:00:00');
    expect(segmentEndText(short)).toBe('00:00:05');
    expect(validateTimeRangeSegments([short])).toBeNull();

    // Sub-second media still gets a 1 second end so the range stays valid.
    const tiny = defaultTimeRangeSegment(0.4);
    expect(segmentEndText(tiny)).toBe('00:00:01');
    expect(validateTimeRangeSegments([tiny])).toBeNull();

    // Duration longer than 10s keeps the 00:00:10 default.
    const long = defaultTimeRangeSegment(3600);
    expect(segmentEndText(long)).toBe('00:00:10');

    // Unknown / null duration falls back to the default.
    expect(segmentEndText(defaultTimeRangeSegment(null))).toBe('00:00:10');
  });

  it('computes smart defaults for newly added rows (previous end + 10s clamped to duration)', () => {
    const first = defaultTimeRangeSegment();
    const second = nextTimeRangeSegment(first, null);
    expect(segmentStartText(second)).toBe('00:00:10');
    expect(segmentEndText(second)).toBe('00:00:20');

    const third = nextTimeRangeSegment(second, null);
    expect(segmentStartText(third)).toBe('00:00:20');
    expect(segmentEndText(third)).toBe('00:00:30');

    // Clamped to a known shorter duration (still valid, at least 1 second).
    const clamped = nextTimeRangeSegment(segmentFromSeconds(20, 25), 30);
    expect(segmentStartText(clamped)).toBe('00:00:25');
    expect(segmentEndText(clamped)).toBe('00:00:30');
    expect(validateTimeRangeSegments([clamped], { mode: 'keep' })).toBeNull();

    // When the previous row already reached the end, the new row still gets a
    // valid 1 second range at the tail.
    const atTail = nextTimeRangeSegment(segmentFromSeconds(50, 60), 60);
    expect(segmentStartText(atTail)).toBe('00:01:00');
    expect(segmentEndText(atTail)).toBe('00:01:01');
    expect(validateTimeRangeSegments([atTail])).toBeNull();

    // A bounded row cap exists for the compact layout.
    expect(MAX_TIME_RANGE_SEGMENTS).toBeGreaterThanOrEqual(4);
  });

  it('builds exact Chinese prompts for keep/remove single and multiple segments', () => {
    const keepSingle = segmentFromSeconds(80, 225);
    expect(buildTimeRangePrompt('keep', [keepSingle])).toBe(
      '保留视频 00:01:20 到 00:03:45 之间的片段，优先不重编码无损导出',
    );

    const keepMulti = [segmentFromSeconds(10, 60), segmentFromSeconds(150, 240)];
    expect(buildTimeRangePrompt('keep', keepMulti)).toBe(
      '保留以下多个区间并按顺序无损拼接：00:00:10-00:01:00、00:02:30-00:04:00',
    );

    const keepThree = [
      segmentFromSeconds(0, 90),
      segmentFromSeconds(180, 300),
      segmentFromSeconds(420, 480),
    ];
    expect(buildTimeRangePrompt('keep', keepThree)).toBe(
      '保留以下多个区间并按顺序无损拼接：00:00:00-00:01:30、00:03:00-00:05:00、00:07:00-00:08:00',
    );

    const removeSingle = segmentFromSeconds(80, 225);
    expect(buildTimeRangePrompt('remove', [removeSingle])).toBe(
      '把 00:01:20-00:03:45 的部分删去，其余部分拼接起来，优先不重编码无损导出',
    );

    const removeMulti = [segmentFromSeconds(10, 30), segmentFromSeconds(120, 165)];
    expect(buildTimeRangePrompt('remove', removeMulti)).toBe(
      '删除以下多个区间，将剩余部分按顺序无损拼接：00:00:10-00:00:30、00:02:00-00:02:45',
    );

    expect(segmentRangeText(removeMulti[0] as ReturnType<typeof segmentFromSeconds>)).toBe(
      '00:00:10-00:00:30',
    );
  });

  it('validates start < end per segment with Chinese messages', () => {
    expect(validateTimeRangeSegments([segmentFromSeconds(10, 60)])).toBeNull();
    expect(validateTimeRangeSegments([segmentFromSeconds(60, 60)])).toBe('开始时间必须小于结束时间');
    expect(validateTimeRangeSegments([segmentFromSeconds(90, 10)])).toBe('开始时间必须小于结束时间');
    expect(
      validateTimeRangeSegments([segmentFromSeconds(10, 60), segmentFromSeconds(120, 120)]),
    ).toBe('第 2 段：开始时间必须小于结束时间');
    expect(validateTimeRangeSegments([])).toBe('请至少填写 1 个时间区间');
  });

  it('rejects overlapping ranges in keep mode but allows them in remove mode', () => {
    const overlapping = [segmentFromSeconds(0, 30), segmentFromSeconds(20, 60)];
    expect(validateTimeRangeSegments(overlapping, { mode: 'keep' })).toBe(
      '第 1 段与第 2 段存在重叠，请调整时间范围以避免重复片段',
    );
    // Unsorted input still reports overlap between the sorted neighbours.
    const unsortedOverlap = [segmentFromSeconds(60, 90), segmentFromSeconds(0, 30), segmentFromSeconds(20, 70)];
    expect(validateTimeRangeSegments(unsortedOverlap, { mode: 'keep' })).toBe(
      '第 2 段与第 3 段存在重叠，请调整时间范围以避免重复片段',
    );
    // Adjacent ranges are allowed (no duplicated footage).
    expect(
      validateTimeRangeSegments([segmentFromSeconds(0, 30), segmentFromSeconds(30, 60)], {
        mode: 'keep',
      }),
    ).toBeNull();
    // Remove mode merges overlaps on the Rust side, so the UI allows them.
    expect(validateTimeRangeSegments(overlapping, { mode: 'remove' })).toBeNull();
    // Default mode is keep, so overlap is rejected when no options are passed.
    expect(validateTimeRangeSegments(overlapping)).toBe(
      '第 1 段与第 2 段存在重叠，请调整时间范围以避免重复片段',
    );
  });

  it('warns (without blocking) when a range exceeds the known media duration', () => {
    expect(timeRangeWarnings([segmentFromSeconds(0, 10)], null)).toEqual([]);
    expect(timeRangeWarnings([segmentFromSeconds(0, 10)], 60)).toEqual([]);
    expect(timeRangeWarnings([segmentFromSeconds(0, 10)], 5)).toEqual([
      '结束时间 00:00:10 超出参考时长 00:00:05，超出部分会被自动截断或忽略',
    ]);
    expect(
      timeRangeWarnings([segmentFromSeconds(0, 10), segmentFromSeconds(20, 70)], 60),
    ).toEqual(['第 2 段结束时间 00:01:10 超出参考时长 00:01:00，超出部分会被自动截断或忽略']);

    const state = validateTimeRangeState('keep', [segmentFromSeconds(0, 10)], 5);
    expect(state.error).toBeNull();
    expect(state.warnings).toHaveLength(1);
  });

  it('round-trips the preset ranges parameter between segments and JSON/text forms', () => {
    const segments = [segmentFromSeconds(0, 90), segmentFromSeconds(180, 300)];
    const json = serializeTimeRangesParam(segments);
    expect(json).toBe(
      '[{"start":"00:00:00","end":"00:01:30"},{"start":"00:03:00","end":"00:05:00"}]',
    );
    expect(parseTimeRangesParam(json)).toEqual(segments);
    expect(parseTimeRangesParam('00:00:00-00:01:30;00:03:00-00:05:00')).toEqual(segments);
    expect(parseTimeRangesParam('00:00:00-00:01:30；00:03:00-00:05:00')).toEqual(segments);
    expect(parseTimeRangesParam('not json')).toBeNull();
    expect(parseTimeRangesParam('[]')).toBeNull();
    expect(parseTimeRangesParam('')).toBeNull();
    expect(parseTimeRangesParam(null)).toBeNull();
    expect(parseTimeRangeModeParam('remove')).toBe('remove');
    expect(parseTimeRangeModeParam('keep')).toBe('keep');
    expect(parseTimeRangeModeParam(undefined)).toBe('keep');
    expect(parseTimeRangeModeParam('nonsense')).toBe('keep');
  });

  it('renders prompt preset templates with supplied and default params', () => {
    const preset: PresetTemplate = {
      version: 'morf-preset-v1',
      id: 'remove-time-range',
      name: '删除指定区间（无损去片并拼接）',
      description: 'd',
      category: 'trim',
      mode: 'per_file',
      outputExt: '',
      argvTemplate: [],
      parameters: [
        { key: 'start', label: '开始时间', type: 'string', defaultValue: '00:00:00' },
        { key: 'end', label: '结束时间', type: 'string', defaultValue: '00:00:10' },
      ],
      kind: 'prompt',
      promptTemplate: '把 {{start}}-{{end}} 的部分删去，其余部分拼接起来，优先不重编码无损导出',
    };
    expect(renderPromptTemplate(preset.promptTemplate as string, preset, {})).toBe(
      '把 00:00:00-00:00:10 的部分删去，其余部分拼接起来，优先不重编码无损导出',
    );
    expect(
      renderPromptTemplate(preset.promptTemplate as string, preset, {
        start: '01:09:00',
        end: '01:23:39',
      }),
    ).toBe('把 01:09:00-01:23:39 的部分删去，其余部分拼接起来，优先不重编码无损导出');
  });
});

describe('TimeRangeBuilder component', () => {
  /** Extract the opening `<button ...>` tag that contains `needle`. */
  function buttonTag(html: string, needle: string): string {
    const index = html.indexOf(needle);
    expect(index).toBeGreaterThanOrEqual(0);
    const start = html.lastIndexOf('<button', index);
    const end = html.indexOf('>', index);
    return html.slice(start, end + 1);
  }

  it('renders keep mode with a default 00:00:00–00:00:10 row and the Chinese prompt preview', () => {
    const html = renderToStaticMarkup(createElement(TimeRangeBuilder, {}));
    expect(html).toContain('data-testid="time-range-builder"');
    expect(html).toContain('保留指定区间');
    expect(html).toContain('删除指定区间');
    // Default keep mode is pressed; remove is not.
    expect(buttonTag(html, 'data-testid="time-range-mode-keep"')).toContain('aria-pressed="true"');
    expect(buttonTag(html, 'data-testid="time-range-mode-remove"')).toContain('aria-pressed="false"');
    // One default row: start 00:00:00 and end 00:00:10.
    expect(html).toContain('data-testid="segment-0-start"');
    expect(html).not.toContain('data-testid="segment-1-start"');
    expect(html).toContain('value="0"');
    expect(html).toContain('value="10"');
    // Single row has no delete button.
    expect(html).not.toContain('data-testid="segment-0-remove"');
    // Prompt preview is the keep-mode single-range phrasing.
    expect(html).toContain('保留视频 00:00:00 到 00:00:10 之间的片段，优先不重编码无损导出');
    // Add-row button is present.
    expect(html).toContain('data-testid="time-range-add"');
    expect(html).toContain('添加区间');
  });

  it('renders multiple rows with per-row delete buttons and multi-range prompt preview', () => {
    const html = renderToStaticMarkup(
      createElement(TimeRangeBuilder, {
        initialMode: 'keep',
        initialSegments: [segmentFromSeconds(0, 90), segmentFromSeconds(180, 300)],
        offlineLabel: '生成方案',
      }),
    );
    expect(html).toContain('data-testid="segment-0-start"');
    expect(html).toContain('data-testid="segment-1-start"');
    expect(html).toContain('区间 1');
    expect(html).toContain('区间 2');
    // Delete buttons are available when more than one row exists.
    expect(html).toContain('data-testid="segment-0-remove"');
    expect(html).toContain('data-testid="segment-1-remove"');
    expect(html).toContain('保留以下多个区间并按顺序无损拼接：00:00:00-00:01:30、00:03:00-00:05:00');
  });

  it('renders remove mode with remove prompt text and custom mode labels', () => {
    const html = renderToStaticMarkup(
      createElement(TimeRangeBuilder, {
        initialMode: 'remove',
        initialSegments: [segmentFromSeconds(60, 120), segmentFromSeconds(240, 300)],
        modeLabels: { keep: '保留区间', remove: '删除区间' },
        offlineLabel: '生成方案',
        onRenderOffline: () => undefined,
        fillLabel: '填入指令台',
      }),
    );
    expect(html).toContain('保留区间');
    expect(html).toContain('删除区间');
    expect(buttonTag(html, 'data-testid="time-range-mode-remove"')).toContain('aria-pressed="true"');
    expect(buttonTag(html, 'data-testid="time-range-mode-keep"')).toContain('aria-pressed="false"');
    expect(html).toContain('删除以下多个区间，将剩余部分按顺序无损拼接：00:01:00-00:02:00、00:04:00-00:05:00');
    expect(html).toContain('填入指令台');
    expect(html).toContain('生成方案');
    // Remove mode is supported by the multi-capability offline button, so it stays enabled.
    expect(buttonTag(html, 'data-testid="time-range-offline"')).not.toContain('disabled=""');
  });

  it('renders inline validation for overlapping keep-mode ranges and disables fill', () => {
    const html = renderToStaticMarkup(
      createElement(TimeRangeBuilder, {
        initialMode: 'keep',
        initialSegments: [segmentFromSeconds(0, 30), segmentFromSeconds(20, 60)],
      }),
    );
    expect(html).toContain('data-testid="time-range-error"');
    expect(html).toContain('第 1 段与第 2 段存在重叠，请调整时间范围以避免重复片段');
    expect(buttonTag(html, 'data-testid="time-range-fill-prompt"')).toContain('disabled=""');
  });

  it('renders inline validation for an invalid start >= end range', () => {
    const html = renderToStaticMarkup(
      createElement(TimeRangeBuilder, {
        initialMode: 'keep',
        initialSegments: [segmentFromSeconds(30, 30)],
      }),
    );
    expect(html).toContain('开始时间必须小于结束时间');
    expect(buttonTag(html, 'data-testid="time-range-fill-prompt"')).toContain('disabled=""');
  });

  it('renders a non-blocking duration warning when a range exceeds the known duration', () => {
    const html = renderToStaticMarkup(
      createElement(TimeRangeBuilder, {
        initialMode: 'keep',
        durationSec: 5,
      }),
    );
    // Default end clamps to the 5s media so there is no warning.
    expect(html).not.toContain('data-testid="time-range-warnings"');
    const overHtml = renderToStaticMarkup(
      createElement(TimeRangeBuilder, {
        initialMode: 'keep',
        initialSegments: [segmentFromSeconds(0, 10)],
        durationSec: 5,
      }),
    );
    expect(overHtml).toContain('data-testid="time-range-warnings"');
    expect(overHtml).toContain('超出参考时长 00:00:05');
  });
});
