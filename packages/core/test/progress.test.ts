import { describe, expect, it } from 'vitest';

import type { ProgressSample } from '../src/runner/progress.js';
import { ProgressParser, parseBitrateToKbps, parseClockToSeconds } from '../src/runner/progress.js';

function parseAll(chunks: string[], durationSec: number | null): ProgressSample[] {
  const samples: ProgressSample[] = [];
  const parser = new ProgressParser({ durationSec, onProgress: (sample) => samples.push(sample) });
  for (const chunk of chunks) parser.feed(chunk);
  parser.finish();
  return samples;
}

const BLOCKS = [
  'frame=30',
  'fps=29.97',
  'stream_0_0_q=28.0',
  'bitrate= 640.5kbits/s',
  'total_size=123456',
  'out_time_us=1000000',
  'out_time_ms=1000000',
  'out_time=00:00:01.000000',
  'dup_frames=0',
  'drop_frames=0',
  'speed=0.5x',
  'progress=continue',
  '',
  'frame=60',
  'fps=30.0',
  'bitrate= 700.0kbits/s',
  'out_time_us=2000000',
  'out_time_ms=2000000',
  'out_time=00:00:02.000000',
  'speed=1.0x',
  'progress=end',
  '',
].join('\n');

describe('ProgressParser', () => {
  it('parses progress blocks and computes percent and etaSec', () => {
    const samples = parseAll([BLOCKS], 10);
    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({
      percent: 10,
      fps: 29.97,
      speed: 0.5,
      bitrateKbps: 640.5,
      etaSec: 18,
      indeterminate: false,
      done: false,
      outTimeSec: 1,
    });
    expect(samples[0]?.outTimeSec).toBeCloseTo(1, 5);
    expect(samples[1]).toMatchObject({
      percent: 100,
      fps: 30,
      speed: 1,
      etaSec: 0,
      indeterminate: false,
      done: true,
    });
  });

  it('handles chunked input split in the middle of lines and keys', () => {
    const chunks: string[] = [];
    // Split into tiny 7-character chunks to simulate arbitrary stream chunks.
    for (let i = 0; i < BLOCKS.length; i += 7) chunks.push(BLOCKS.slice(i, i + 7));
    const samples = parseAll(chunks, 10);
    expect(samples).toHaveLength(2);
    expect(samples[0]?.percent).toBe(10);
    expect(samples[1]?.done).toBe(true);
  });

  it('handles CRLF line endings', () => {
    const samples = parseAll([BLOCKS.replace(/\n/g, '\r\n')], 10);
    expect(samples).toHaveLength(2);
    expect(samples[0]?.percent).toBe(10);
  });

  it('is indeterminate (percent null, etaSec null) when durationSec is null', () => {
    const samples = parseAll([BLOCKS], null);
    expect(samples).toHaveLength(2);
    for (const sample of samples) {
      expect(sample.indeterminate).toBe(true);
      expect(sample.percent).toBeNull();
      expect(sample.etaSec).toBeNull();
    }
    expect(samples[0]?.outTimeSec).toBeCloseTo(1, 5);
    expect(samples[1]?.done).toBe(true);
  });

  it('falls back to out_time clock and out_time_ms when out_time_us is missing', () => {
    const viaMs = ['fps=25', 'out_time_ms=2500000', 'speed=2.0x', 'progress=continue', ''].join('\n');
    const samplesMs = parseAll([viaMs], 10);
    expect(samplesMs[0]?.percent).toBe(25);
    expect(samplesMs[0]?.etaSec).toBe(4);

    const viaClock = ['fps=25', 'out_time=00:00:05.000000', 'speed=1.0x', 'progress=continue', ''].join('\n');
    const samplesClock = parseAll([viaClock], 10);
    expect(samplesClock[0]?.percent).toBe(50);
    expect(samplesClock[0]?.etaSec).toBe(5);
  });

  it('leaves etaSec null when speed is zero/invalid but still reports percent', () => {
    const block = ['out_time_us=5000000', 'speed=0x', 'progress=continue', ''].join('\n');
    const samples = parseAll([block], 10);
    expect(samples[0]?.percent).toBe(50);
    expect(samples[0]?.etaSec).toBeNull();
  });

  it('reports indeterminate before any progress block with out_time', () => {
    const samples = parseAll(['fps=30\nspeed=1.0x\nprogress=continue\n'], 10);
    // Emits a sample per progress=continue block, but no percent without out_time.
    expect(samples).toHaveLength(1);
    expect(samples[0]?.percent).toBeNull();
  });

  it('ignores a trailing partial line without a progress block', () => {
    const samples = parseAll(['frame=10\nfps=30\nout_time_us=1000', '000\nprogress=end\n'], 1);
    // The split out_time_us value line was reassembled from two chunks; no partial flush needed.
    expect(samples).toHaveLength(1);
    expect(samples[0]?.percent).toBe(100);
  });
});

describe('progress helpers', () => {
  it('parses bitrates into kbps', () => {
    expect(parseBitrateToKbps('640.5kbits/s')).toBe(640.5);
    expect(parseBitrateToKbps('1.5Mbits/s')).toBe(1500);
    expect(parseBitrateToKbps('N/A')).toBeNull();
    expect(parseBitrateToKbps('')).toBeNull();
    expect(parseBitrateToKbps('garbage')).toBeNull();
  });

  it('parses clocks into seconds', () => {
    expect(parseClockToSeconds('00:00:01.500000')).toBe(1.5);
    expect(parseClockToSeconds('01:02:03.250')).toBeCloseTo(3723.25, 5);
    expect(parseClockToSeconds('N/A')).toBeNull();
    expect(parseClockToSeconds('nonsense')).toBeNull();
  });
});
