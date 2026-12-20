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
  segmentFromSeconds,
  segmentStartSeconds,
  segmentStartText,
  segmentEndText,
  validateTimeRangeSegments,
} from '../src/renderer/src/lib/time-range';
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

  it('builds exact Chinese prompts for keep/remove single and multiple segments', () => {
    const keepSingle = segmentFromSeconds(80, 225);
    expect(buildTimeRangePrompt('keep', [keepSingle])).toBe(
      '保留视频 00:01:20 到 00:03:45 之间的片段，优先不重编码无损导出',
    );

    const keepMulti = [segmentFromSeconds(10, 60), segmentFromSeconds(150, 240)];
    expect(buildTimeRangePrompt('keep', keepMulti)).toBe(
      '仅保留视频 00:00:10 到 00:01:00、00:02:30 到 00:04:00 的片段并按顺序无损拼接导出',
    );

    const removeSingle = segmentFromSeconds(80, 225);
    expect(buildTimeRangePrompt('remove', [removeSingle])).toBe(
      '把 00:01:20-00:03:45 的部分删去，其余部分拼接起来，优先不重编码无损导出',
    );

    const removeMulti = [segmentFromSeconds(10, 30), segmentFromSeconds(120, 165)];
    expect(buildTimeRangePrompt('remove', removeMulti)).toBe(
      '把 00:00:10-00:00:30、00:02:00-00:02:45 的部分删去，其余部分按顺序拼接起来，优先不重编码无损导出',
    );
  });

  it('validates end > start per segment', () => {
    expect(validateTimeRangeSegments([segmentFromSeconds(10, 60)])).toBeNull();
    expect(validateTimeRangeSegments([segmentFromSeconds(60, 60)])).toBe('结束时间必须晚于开始时间');
    expect(validateTimeRangeSegments([segmentFromSeconds(90, 10)])).toBe('结束时间必须晚于开始时间');
    expect(
      validateTimeRangeSegments([segmentFromSeconds(10, 60), segmentFromSeconds(120, 120)]),
    ).toBe('第 2 段：结束时间必须晚于开始时间');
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
