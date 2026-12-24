import { describe, expect, it } from 'vitest';

import {
  DEFAULT_AUTO_CLEAR_COMPLETED,
  DEFAULT_AUTO_CLEAR_MEDIA_POOL_ON_COMPLETE,
  DEFAULT_OUTPUT_CUSTOM_SUFFIX,
  DEFAULT_OUTPUT_NAMING_MODE,
  DEFAULT_REPLACE_ORIGINAL,
  withConfigDefaults,
} from '../src/shared/channels';
import {
  OUTPUT_NAMING_LABEL,
  OUTPUT_NAMING_OPTIONS,
  sanitizeOutputSuffix,
  previewOutputFileName,
  planJobSourceIndices,
  effectivePlanDependencies,
  directJobInputIndices,
} from '../src/renderer/src/lib/naming';
import type { JobSpec, MediaProbeSummary } from '../src/shared/channels';

function media(path: string, fileName?: string): MediaProbeSummary {
  const name = fileName ?? path.replace(/\\/g, '/').split('/').pop() ?? path;
  const dot = name.lastIndexOf('.');
  return {
    path,
    fileName: name,
    ext: dot > 0 ? name.slice(dot + 1) : '',
    sizeBytes: 1024,
    formatName: 'mp4',
    durationSec: 60,
    bitRate: 800_000,
    videoStreams: [],
    audioStreams: [],
    subtitleStreams: [],
  };
}

function job(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'j1',
    title: 'copy',
    inputIndices: [0],
    outputFileName: 'clip_planned.mp4',
    outputExt: 'mp4',
    argv: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
    riskLevel: 'safe',
    explanation: 'copy',
    dependsOn: [],
    intermediate: false,
    ...overrides,
  };
}

describe('output naming helpers', () => {
  it('sanitizes Windows-illegal suffix characters and trailing dots', () => {
    expect(sanitizeOutputSuffix('_morf')).toBe('_morf');
    expect(sanitizeOutputSuffix(' a\\b/c:d*e?f"g<h>i|j ')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(sanitizeOutputSuffix('_trimmed...   ')).toBe('_trimmed');
    expect(sanitizeOutputSuffix('')).toBe('_morf');
    expect(sanitizeOutputSuffix('...')).toBe('_morf');
    expect(sanitizeOutputSuffix('   ')).toBe('_morf');
    expect(sanitizeOutputSuffix('x\u0000\u001fy')).toBe('xy');
  });

  it('preview keeps planned name for preset-default and intermediate jobs', () => {
    const files = [media('C:\\media\\clip.mp4')];
    expect(previewOutputFileName(job(), files, 'preset-default', '_morf')).toBe('clip_planned.mp4');
    expect(
      previewOutputFileName(job({ intermediate: true }), files, 'keep-original', '_morf'),
    ).toBe('clip_planned.mp4');
    expect(
      previewOutputFileName(job({ intermediate: true }), files, 'custom-suffix', '_morf'),
    ).toBe('clip_planned.mp4');
  });

  it('preview resolves single-source names under keep-original and custom-suffix', () => {
    const files = [media('C:\\media\\clip.mov')];
    expect(previewOutputFileName(job(), files, 'keep-original', '_morf')).toBe('clip.mp4');
    expect(previewOutputFileName(job(), files, 'custom-suffix', '_morf')).toBe('clip_morf.mp4');
    expect(previewOutputFileName(job(), files, 'custom-suffix', '_final:v1')).toBe(
      'clip_final_v1.mp4',
    );
  });

  it('preview keeps planned name for multi-file merge under keep-original and appends suffix for custom-suffix', () => {
    const files = [media('C:\\media\\a.mp4'), media('C:\\media\\subs.srt')];
    const merge = job({
      inputIndices: [0, 1],
      outputFileName: 'a_merged_subbed.mp4',
    });
    expect(previewOutputFileName(merge, files, 'keep-original', '_morf')).toBe(
      'a_merged_subbed.mp4',
    );
    expect(previewOutputFileName(merge, files, 'custom-suffix', '_morf')).toBe(
      'a_merged_subbed_morf.mp4',
    );
    // does not duplicate an already-present suffix
    const already = job({
      inputIndices: [0, 1],
      outputFileName: 'a_merged_morf.mp4',
    });
    expect(previewOutputFileName(already, files, 'custom-suffix', '_morf')).toBe(
      'a_merged_morf.mp4',
    );
  });

  it('preview resolves a chained final job against its single transitive source', () => {
    const files = [media('C:\\media\\DSOD-041.mp4')];
    const concat = job({
      id: 'concat',
      inputIndices: [],
      dependsOn: ['seg_0', 'seg_1'],
      outputFileName: 'DSOD-041_edited.mp4',
      argv: ['-f', 'concat', '-i', '{{CONCAT_LIST:seg_0,seg_1}}', '{{OUTPUT}}'],
    });
    // sourceIndices resolved transitively from the chain
    expect(previewOutputFileName(concat, files, 'keep-original', '_morf', [0])).toBe(
      'DSOD-041.mp4',
    );
    expect(previewOutputFileName(concat, files, 'custom-suffix', '_morf', [0])).toBe(
      'DSOD-041_morf.mp4',
    );
  });

  it('derives plan source indices transitively across chained jobs', () => {
    const seg0 = job({
      id: 'seg_0',
      intermediate: true,
      outputFileName: 'clip_part1.mp4',
    });
    const seg1 = job({
      id: 'seg_1',
      intermediate: true,
      outputFileName: 'clip_part2.mp4',
    });
    const concat = job({
      id: 'concat',
      inputIndices: [],
      dependsOn: ['seg_0', 'seg_1'],
      outputFileName: 'clip_edited.mp4',
      argv: ['-f', 'concat', '-i', '{{CONCAT_LIST:seg_0,seg_1}}', '{{OUTPUT}}'],
    });
    const map = planJobSourceIndices([seg0, seg1, concat]);
    expect(map['seg_0']).toEqual([0]);
    expect(map['seg_1']).toEqual([0]);
    expect(map['concat']).toEqual([0]);
  });

  it('reports dependencies and direct inputs from placeholders', () => {
    const chained = job({
      inputIndices: [],
      dependsOn: ['a'],
      argv: [
        '-i',
        '{{JOB_b_OUTPUT}}',
        '-f',
        'concat',
        '-i',
        '{{CONCAT_LIST:INPUT_2,c}}',
        '{{OUTPUT}}',
      ],
    });
    expect(effectivePlanDependencies(chained)).toEqual(['a', 'b', 'c']);
    expect(directJobInputIndices(chained)).toEqual([2]);
  });

  it('exposes config defaults safe for legacy persisted configs', () => {
    expect(DEFAULT_OUTPUT_NAMING_MODE).toBe('preset-default');
    expect(DEFAULT_OUTPUT_CUSTOM_SUFFIX).toBe('_morf');
    expect(DEFAULT_AUTO_CLEAR_COMPLETED).toBe(false);
    expect(DEFAULT_AUTO_CLEAR_MEDIA_POOL_ON_COMPLETE).toBe(false);
    expect(DEFAULT_REPLACE_ORIGINAL).toBe(false);
    expect(OUTPUT_NAMING_OPTIONS).toEqual([
      'preset-default',
      'keep-original',
      'custom-suffix',
    ]);
    expect(OUTPUT_NAMING_LABEL['keep-original']).toBe('保留原文件名');

    const legacy = withConfigDefaults({
      providers: [],
      activeProviderId: 'p',
    });
    expect(legacy.outputNamingMode).toBe('preset-default');
    expect(legacy.outputCustomSuffix).toBe('_morf');
    expect(legacy.autoClearCompleted).toBe(false);
    expect(legacy.autoClearMediaPoolOnComplete).toBe(false);
    expect(legacy.replaceOriginal).toBe(false);
    expect(legacy.conflictPolicy).toBe('rename');

    const configured = withConfigDefaults({
      providers: [],
      activeProviderId: 'p',
      outputNamingMode: 'custom-suffix',
      outputCustomSuffix: '_final',
      autoClearCompleted: true,
      autoClearMediaPoolOnComplete: true,
      replaceOriginal: true,
    });
    expect(configured.outputNamingMode).toBe('custom-suffix');
    expect(configured.outputCustomSuffix).toBe('_final');
    expect(configured.autoClearCompleted).toBe(true);
    expect(configured.autoClearMediaPoolOnComplete).toBe(true);
    expect(configured.replaceOriginal).toBe(true);
  });
});
