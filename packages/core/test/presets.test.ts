import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { validateJobSpec } from '../src/guard/index.js';
import { BUILTIN_PRESETS } from '../src/presets/builtins.js';
import {
  exportPresetsJson,
  importPresetsJson,
  renderAndGuardPreset,
  renderPreset,
} from '../src/presets/index.js';
import { PresetTemplateSchema } from '../src/schema/index.js';

describe('BUILTIN_PRESETS', () => {
  it('contains exactly 10 valid built-in presets with unique ids', () => {
    expect(BUILTIN_PRESETS).toHaveLength(10);
    const ids = new Set<string>();
    for (const preset of BUILTIN_PRESETS) {
      const parsed = PresetTemplateSchema.parse(preset);
      expect(parsed.version).toBe('morf-preset-v1');
      expect(ids.has(parsed.id)).toBe(false);
      ids.add(parsed.id);
    }
    expect(ids.size).toBe(10);
  });

  it('renders each preset into guard-valid JobSpecs with per-file and merge modes handled', () => {
    const input = '/media/movie.mp4';
    const twoInputs = ['/media/movie.mp4', '/media/subtitles.srt'];
    for (const preset of BUILTIN_PRESETS) {
      const inputs = preset.mode === 'merge_all' ? twoInputs : [input];
      const jobs = renderPreset(preset, inputs, '/out');
      expect(jobs.length, preset.id).toBe(1);
      for (const job of jobs) {
        expect(job.outputExt.length).toBeGreaterThan(0);
        expect(job.outputExt.startsWith('.')).toBe(false);
        expect(() => validateJobSpec(job, inputs), `${preset.id} ${JSON.stringify(job.argv)}`).not.toThrow();
        expect(job.argv[0]?.startsWith('-')).toBe(true);
        // Only the runtime placeholders {{INPUT_n}} / {{OUTPUT}} may remain.
        const leftover = job.argv.join(' ').replace(/\{\{INPUT_\d+\}\}|\{\{OUTPUT\}\}/g, '');
        expect(leftover, preset.id).not.toContain('{{');
      }
    }
  });

  it('all per-file presets render one job per input and substitute the right input index', () => {
    const perFile = BUILTIN_PRESETS.filter((p) => p.mode === 'per_file');
    expect(perFile.length).toBe(8);
    const inputs = ['/media/a.mp4', '/media/b.mp4'];
    for (const preset of perFile) {
      const jobs = renderPreset(preset, inputs, '/out');
      expect(jobs, preset.id).toHaveLength(2);
      expect(jobs[0]?.argv).toContain('{{INPUT_0}}');
      expect(jobs[0]?.argv.join(' ')).not.toContain('{{INPUT_1}}');
      expect(jobs[1]?.argv).toContain('{{INPUT_1}}');
      expect(jobs[1]?.argv.join(' ')).not.toContain('{{INPUT_0}}');
      expect(jobs[0]?.inputIndices).toEqual([0]);
      expect(jobs[1]?.inputIndices).toEqual([1]);
      expect(jobs[0]?.outputFileName).toContain('a');
      expect(jobs[1]?.outputFileName).toContain('b');
    }
  });

  it('render merge_all presets as a single job over all inputs', () => {
    const mergeAll = BUILTIN_PRESETS.filter((p) => p.mode === 'merge_all');
    expect(mergeAll.length).toBe(2);
    const inputs = ['/media/a.mp4', '/media/b.mp4'];
    for (const preset of mergeAll) {
      const jobs = renderPreset(preset, inputs, '/out');
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.inputIndices).toEqual([0, 1]);
      expect(jobs[0]?.id).toContain('-merged');
    }
  });

  it('renders parameter slots with defaults and overrides', () => {
    const editing = BUILTIN_PRESETS.find((p) => p.id === 'editing-mp4-h264');
    expect(editing).toBeDefined();
    const defaultJobs = renderPreset(editing!, ['/media/clip.mov'], '/out');
    expect(defaultJobs[0]?.argv).toContain('20');
    expect(defaultJobs[0]?.argv).toContain('192k');
    expect(defaultJobs[0]?.outputFileName).toBe('clip_editing.mp4');
    expect(defaultJobs[0]?.riskLevel).toBe('reencode');

    const customJobs = renderPreset(editing!, ['/media/clip.mov'], '/out', { crf: 16, audioBitrate: '320k' });
    const argv = customJobs[0]?.argv ?? [];
    expect(argv[argv.indexOf('-crf') + 1]).toBe('16');
    expect(argv[argv.indexOf('-b:a') + 1]).toBe('320k');
    expect(argv).toContain('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    expect(argv).toContain('+faststart');
  });

  it('hardware compression preset uses AMF-safe -rc cqp flags and never passes -crf', () => {
    const preset = BUILTIN_PRESETS.find((p) => p.id === 'hardware-accelerated-compression');
    expect(preset).toBeDefined();
    const jobs = renderPreset(preset!, ['/media/clip.mp4'], '/out', { videoEncoder: 'hevc_amf', qp: 24 });
    const argv = jobs[0]?.argv ?? [];
    expect(argv[argv.indexOf('-c:v') + 1]).toBe('hevc_amf');
    expect(argv[argv.indexOf('-rc') + 1]).toBe('cqp');
    expect(argv[argv.indexOf('-qp_i') + 1]).toBe('24');
    expect(argv[argv.indexOf('-qp_p') + 1]).toBe('24');
    expect(argv).toContain('-quality');
    expect(argv).toContain('balanced');
    expect(argv).not.toContain('-crf');
  });

  it('lossless trim uses -c copy and speed preset uses setpts + atempo', () => {
    const trim = BUILTIN_PRESETS.find((p) => p.id === 'lossless-trim')!;
    const trimArgv = renderPreset(trim, ['/media/a.mp4'], '/out', { start: '00:00:01', end: '00:00:04' })[0]?.argv ?? [];
    expect(trimArgv[trimArgv.indexOf('-ss') + 1]).toBe('00:00:01');
    expect(trimArgv[trimArgv.indexOf('-to') + 1]).toBe('00:00:04');
    expect(trimArgv[trimArgv.indexOf('-c') + 1]).toBe('copy');
    expect(renderPreset(trim, ['/media/a.mp4'], '/out')[0]?.riskLevel).toBe('safe');

    const speed = BUILTIN_PRESETS.find((p) => p.id === 'sync-speed-adjust')!;
    const speedArgv =
      renderPreset(speed, ['/media/a.mp4'], '/out', {
        setptsExpr: '0.25*PTS',
        atempoFilter: 'atempo=2.0,atempo=2.0',
      })[0]?.argv ?? [];
    expect(speedArgv[speedArgv.indexOf('-vf') + 1]).toBe('setpts=0.25*PTS');
    expect(speedArgv[speedArgv.indexOf('-af') + 1]).toBe('atempo=2.0,atempo=2.0');
  });

  it('throws when a render would contain unresolved parameters', () => {
    const broken = {
      ...BUILTIN_PRESETS[0]!,
      argvTemplate: ['-i', '{{INPUT_0}}', '-crf', '{{unknownParam}}', '{{OUTPUT}}'],
    };
    expect(() => renderPreset(broken, ['/media/a.mp4'], '/out')).toThrow(/unknownParam/);
  });

  it('pixel uses .-prefixed outputExt normalization and suffix', () => {
    const preset = { ...BUILTIN_PRESETS[0]!, outputExt: '.mp4', outputSuffix: '_x' };
    const jobs = renderPreset(preset, ['/media/a.mp4'], '/out');
    expect(jobs[0]?.outputFileName).toBe('a_x.mp4');
    expect(jobs[0]?.outputExt).toBe('mp4');
  });

  it('renders and guards preset jobs through validateAndResolveJob', async () => {
    const preset = BUILTIN_PRESETS.find((p) => p.id === 'extract-audio')!;
    const guarded = await renderAndGuardPreset(preset, [path.resolve('/media/a.mp4')], path.resolve('/out'), {
      container: 'mp3',
      codec: 'libmp3lame',
      audioOptions: '-b:a 192k',
    });
    expect(guarded).toHaveLength(1);
    expect(guarded[0]?.resolvedArgv).toContain(path.resolve('/media/a.mp4'));
    expect(guarded[0]?.outputPath).toBe(path.join(path.resolve('/out'), 'a_audio.mp3'));
    expect(guarded[0]?.resolvedArgv.join(' ')).not.toContain('{{');
  });
});

describe('preset JSON export / import', () => {
  it('round-trips built-in presets', () => {
    const json = exportPresetsJson(BUILTIN_PRESETS);
    const parsed = JSON.parse(json) as { version: string; presets: unknown[] };
    expect(parsed.version).toBe('morf-preset-v1');
    expect(parsed.presets).toHaveLength(10);

    const imported = importPresetsJson(json);
    expect(imported).toEqual(BUILTIN_PRESETS);
  });

  it('rejects malformed JSON and invalid preset entries', () => {
    expect(() => importPresetsJson('{nope')).toThrow(/Invalid presets JSON/);
    expect(() => importPresetsJson('{"foo": 1}')).toThrow(/presets/);
    expect(() =>
      importPresetsJson(JSON.stringify([{ version: 'wrong', id: 'x', name: 'x', description: '', category: 'x', mode: 'per_file', outputExt: 'mp4', argvTemplate: ['{{OUTPUT}}'], parameters: [] }])),
    ).toThrow(/Invalid preset at index 0/);
  });

  it('accepts a bare array and wrapped object forms', () => {
    const bare = importPresetsJson(JSON.stringify([BUILTIN_PRESETS[0]]));
    expect(bare).toEqual([BUILTIN_PRESETS[0]]);
  });
});
