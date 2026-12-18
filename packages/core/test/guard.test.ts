import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  GuardError,
  resolveSafeOutputPath,
  validateAndResolveJob,
  validateJobSpec,
} from '../src/guard/index.js';
import type { JobSpec } from '../src/schema/index.js';

let tmpDir = '';
let inputA = '';
let inputB = '';

function makeJob(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job-1',
    title: 'Test job',
    inputIndices: [0],
    outputFileName: 'out.mp4',
    outputExt: 'mp4',
    argv: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
    riskLevel: 'safe',
    explanation: 'test',
    ...overrides,
  };
}

beforeAll(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'morf-guard-'));
  inputA = path.join(tmpDir, 'inputA.mp4');
  inputB = path.join(tmpDir, 'InputB.MP4');
  await writeFile(inputA, 'a');
  await writeFile(inputB, 'b');
});

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('validateJobSpec', () => {
  it('accepts a valid stream-copy job', () => {
    expect(() => validateJobSpec(makeJob(), [inputA])).not.toThrow();
  });

  it('rejects argv[0] invoking ffmpeg or an executable path', () => {
    for (const bad of ['ffmpeg', 'ffmpeg.exe', 'FFPROBE', 'ffprobe.exe', 'C:\\tools\\ffmpeg.exe', 'cmd', 'powershell.exe', 'node.exe', 'foo.exe', './ffmpeg']) {
      const job = makeJob({ argv: [bad, '-i', '{{INPUT_0}}', '{{OUTPUT}}'] });
      expect(() => validateJobSpec(job, [inputA]), `expected ${bad} to be rejected`).toThrow(GuardError);
    }
  });

  it('rejects suspicious shell chaining tokens', () => {
    const cases: string[][] = [
      ['-i', '{{INPUT_0}}', '&&', 'del', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', '||', 'echo', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', ';', 'calc', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', '|', 'more', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', '>', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', '>>', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', 'foo&&bar', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', 'echo hi || whoami', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', '`whoami`', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', '$(whoami)', '{{OUTPUT}}'],
      ['-i', '{{INPUT_0}}', 'x;whoami', '{{OUTPUT}}'],
    ];
    for (const argv of cases) {
      expect(() => validateJobSpec(makeJob({ argv }), [inputA]), JSON.stringify(argv)).toThrow(GuardError);
    }
  });

  it('allows legitimate -filter_complex semicolon chains', () => {
    const argv = [
      '-i',
      '{{INPUT_0}}',
      '-filter_complex',
      '[0:v]split[a][b];[a]palettegen[p];[b][p]paletteuse[out]',
      '-map',
      '[out]',
      '{{OUTPUT}}',
    ];
    expect(() => validateJobSpec(makeJob({ argv }), [inputA])).not.toThrow();

    const vf = ['-i', '{{INPUT_0}}', '-filter_complex', '[0:v]scale=320:240[v];[v]fps=10[o]', '-map', '[o]', '{{OUTPUT}}'];
    expect(() => validateJobSpec(makeJob({ argv: vf }), [inputA])).not.toThrow();
  });

  it('still rejects shell chaining inside filter expressions', () => {
    const argv = ['-i', '{{INPUT_0}}', '-filter_complex', '[0:v]scale=320:240[v] && calc', '{{OUTPUT}}'];
    expect(() => validateJobSpec(makeJob({ argv }), [inputA])).toThrow(GuardError);
    const backtick = ['-i', '{{INPUT_0}}', '-vf', 'scale=320:240`whoami`', '{{OUTPUT}}'];
    expect(() => validateJobSpec(makeJob({ argv: backtick }), [inputA])).toThrow(GuardError);
  });

  it('blocks network protocols unless explicitly enabled', () => {
    for (const url of ['http://example.com/a.mp4', 'https://example.com/a.mp4', 'rtsp://cam/stream', 'rtmp://host/live', 'tcp://1.2.3.4:1234', 'udp://1.2.3.4:1234']) {
      const argv = ['-i', url, '-c', 'copy', '{{OUTPUT}}'];
      expect(() => validateJobSpec(makeJob({ argv }), [inputA])).toThrow(/protocol/i);
      const allowedArgv = ['-i', url, '-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'];
      expect(() =>
        validateJobSpec(makeJob({ argv: allowedArgv }), [inputA], { allowNetworkProtocols: true }),
      ).not.toThrow();
    }
    const concat = ['-i', 'concat:{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'];
    expect(() => validateJobSpec(makeJob({ argv: concat }), [inputA])).toThrow(GuardError);
  });

  it('validates placeholder indices and counts', () => {
    // Missing input placeholder
    expect(() => validateJobSpec(makeJob({ argv: ['-c', 'copy', '{{OUTPUT}}'] }), [inputA])).toThrow(GuardError);
    // Out-of-bounds input placeholder
    expect(() => validateJobSpec(makeJob({ argv: ['-i', '{{INPUT_1}}', '{{OUTPUT}}'] }), [inputA])).toThrow(GuardError);
    // Placeholder not declared in inputIndices
    expect(() =>
      validateJobSpec(makeJob({ inputIndices: [0], argv: ['-i', '{{INPUT_0}}', '-i', '{{INPUT_1}}', '{{OUTPUT}}'] }), [inputA, inputB]),
    ).toThrow(GuardError);
    // Missing output placeholder
    expect(() => validateJobSpec(makeJob({ argv: ['-i', '{{INPUT_0}}'] }), [inputA])).toThrow(GuardError);
    // Multiple output placeholders
    expect(() => validateJobSpec(makeJob({ argv: ['-i', '{{INPUT_0}}', '{{OUTPUT}}', '{{OUTPUT}}'] }), [inputA])).toThrow(GuardError);
    // Malformed output placeholder
    expect(() => validateJobSpec(makeJob({ argv: ['-i', '{{INPUT_0}}', '{{OUTPUT'] }), [inputA])).toThrow(GuardError);
    // Unresolved param placeholder
    expect(() => validateJobSpec(makeJob({ argv: ['-i', '{{INPUT_0}}', '-crf', '{{quality}}', '{{OUTPUT}}'] }), [inputA])).toThrow(GuardError);
  });

  it('rejects out-of-bounds and duplicate inputIndices', () => {
    expect(() => validateJobSpec(makeJob({ inputIndices: [1] }), [inputA])).toThrow(GuardError);
    expect(() => validateJobSpec(makeJob({ inputIndices: [-1] }), [inputA])).toThrow(GuardError);
    expect(() => validateJobSpec(makeJob({ inputIndices: [0, 0] }), [inputA])).toThrow(GuardError);
    expect(() => validateJobSpec(makeJob({ inputIndices: [] }), [inputA])).toThrow(GuardError);
  });
});

describe('validateAndResolveJob path safety', () => {
  it('resolves placeholders and output path', async () => {
    const guarded = await validateAndResolveJob(makeJob(), [inputA], tmpDir);
    expect(guarded.resolvedArgv).toEqual(['-i', inputA, '-c', 'copy', path.join(tmpDir, 'out.mp4')]);
    expect(guarded.outputPath).toBe(path.join(tmpDir, 'out.mp4'));
    expect(guarded.skipped).toBe(false);
  });

  it('rejects .. path traversal and rooted output names escaping outputDir', async () => {
    expect(() => resolveSafeOutputPath(tmpDir, '../escape.mp4')).toThrow(GuardError);
    expect(() => resolveSafeOutputPath(tmpDir, 'sub/../../escape.mp4')).toThrow(GuardError);
    await expect(validateAndResolveJob(makeJob({ outputFileName: '../evil.mp4' }), [inputA], tmpDir)).rejects.toThrow(GuardError);
    // An absolute path inside outputDir is acceptable; outside is rejected.
    const outside = path.resolve(os.tmpdir(), 'elsewhere.mp4');
    await expect(validateAndResolveJob(makeJob({ outputFileName: outside }), [inputA], tmpDir)).rejects.toThrow(GuardError);
  });

  it('refuses overwriting any input file (including case-insensitive Windows match)', async () => {
    await expect(
      validateAndResolveJob(makeJob({ outputFileName: 'inputA.mp4' }), [inputA], tmpDir, { conflictPolicy: 'overwrite' }),
    ).rejects.toThrow(GuardError);

    // On Windows `InputB.MP4` and `inputb.mp4` refer to the same file.
    const differentCase = process.platform === 'win32' ? 'inputb.mp4' : 'InputB.MP4';
    await expect(
      validateAndResolveJob(makeJob({ outputFileName: differentCase }), [inputB], tmpDir, { conflictPolicy: 'overwrite' }),
    ).rejects.toThrow(GuardError);
  });

  it('applies rename conflict policy', async () => {
    await writeFile(path.join(tmpDir, 'exists.mp4'), 'existing');
    const first = await validateAndResolveJob(makeJob({ outputFileName: 'exists.mp4' }), [inputA], tmpDir);
    expect(path.basename(first.outputPath)).toBe('exists (1).mp4');
    await writeFile(path.join(tmpDir, 'exists (1).mp4'), 'existing');
    const second = await validateAndResolveJob(makeJob({ outputFileName: 'exists.mp4' }), [inputA], tmpDir);
    expect(path.basename(second.outputPath)).toBe('exists (2).mp4');
  });

  it('applies overwrite policy and injects -y', async () => {
    await writeFile(path.join(tmpDir, 'over.mp4'), 'existing');
    const guarded = await validateAndResolveJob(makeJob({ outputFileName: 'over.mp4' }), [inputA], tmpDir, {
      conflictPolicy: 'overwrite',
    });
    expect(guarded.outputPath).toBe(path.join(tmpDir, 'over.mp4'));
    expect(guarded.resolvedArgv[0]).toBe('-y');
    expect(guarded.resolvedArgv).toContain('-y');
  });

  it('applies skip policy', async () => {
    await writeFile(path.join(tmpDir, 'skip.mp4'), 'existing');
    const guarded = await validateAndResolveJob(makeJob({ outputFileName: 'skip.mp4' }), [inputA], tmpDir, {
      conflictPolicy: 'skip',
    });
    expect(guarded.skipped).toBe(true);
    expect(guarded.outputPath).toBe(path.join(tmpDir, 'skip.mp4'));
  });

  it('resolves multiple inputs with distinct placeholders', async () => {
    const job = makeJob({
      inputIndices: [0, 1],
      outputFileName: 'merged.mp4',
      argv: ['-i', '{{INPUT_0}}', '-i', '{{INPUT_1}}', '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '{{OUTPUT}}'],
    });
    const guarded = await validateAndResolveJob(job, [inputA, inputB], tmpDir);
    expect(guarded.resolvedArgv).toContain(inputA);
    expect(guarded.resolvedArgv).toContain(inputB);
    expect(guarded.resolvedArgv[guarded.resolvedArgv.length - 1]).toBe(path.join(tmpDir, 'merged.mp4'));
  });
});
