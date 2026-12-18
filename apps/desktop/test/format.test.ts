import { describe, expect, it } from 'vitest';

import {
  RISK_LABEL,
  JOB_STATE_LABEL,
  extractMediaChips,
  formatArgvPreview,
  formatBytes,
  formatDuration,
  formatEta,
  formatFps,
  formatSizeDelta,
  formatSpeed,
  isImageMedia,
  parseArgvLine,
} from '../src/renderer/src/lib/format';
import type { MediaProbeSummary } from '../src/shared/channels';

const sampleVideo: MediaProbeSummary = {
  path: 'C:\\media\\clip.mp4',
  fileName: 'clip.mp4',
  ext: 'mp4',
  sizeBytes: 104_857_600,
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationSec: 125.4,
  bitRate: 6_400_000,
  videoStreams: [
    {
      index: 0,
      codec: 'hevc',
      width: 3840,
      height: 2160,
      fps: 59.94,
      pixFmt: 'yuv420p10le',
      bitDepth: 10,
      isHdr: true,
    },
  ],
  audioStreams: [{ index: 1, codec: 'aac', channels: 2, sampleRate: 48000, language: 'eng' }],
  subtitleStreams: [{ index: 2, codec: 'hdmv_pgs_subtitle', isImageBased: true, language: 'eng' }],
};

describe('format helpers', () => {
  it('formats byte sizes with binary units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.00 KB');
    expect(formatBytes(104_857_600)).toBe('100 MB');
  });

  it('formats durations and ETAs', () => {
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(125.4)).toBe('2:05');
    expect(formatDuration(3725)).toBe('1:02:05');
    expect(formatEta(45)).toBe('45s');
    expect(formatEta(125)).toBe('2m 5s');
    expect(formatEta(3900)).toBe('1h 5m');
  });

  it('formats speed, fps and size deltas', () => {
    expect(formatSpeed(1.234)).toBe('1.23x');
    expect(formatFps(59.94)).toBe('59.9 FPS');
    expect(formatSizeDelta(1000, 500)).toBe('-50%');
    expect(formatSizeDelta(1000, 1500)).toBe('+50%');
    expect(formatSizeDelta(null, 1500)).toBeNull();
  });

  it('extracts media chips including bit depth, HDR and track counts', () => {
    const chips = extractMediaChips(sampleVideo);
    expect(chips.primary).toEqual(['3840×2160', 'HEVC', '59.94 FPS']);
    expect(chips.hasHdr).toBe(true);
    expect(chips.bitDepthLabel).toBe('10-bit');
    expect(chips.trackLabel).toBe('1 音轨 · 1 字幕');
  });

  it('recognizes image media by extension', () => {
    expect(isImageMedia(sampleVideo)).toBe(false);
    expect(
      isImageMedia({ ...sampleVideo, ext: 'png', videoStreams: [], audioStreams: [], subtitleStreams: [] }),
    ).toBe(true);
  });

  it('roundtrips argv preview quoting and splitting', () => {
    const argv = [
      '-i',
      'C:\\my videos\\clip 1.mp4',
      '-c:v',
      'libx264',
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '{{OUTPUT}}',
    ];
    const preview = formatArgvPreview(argv);
    // Quoted arguments escape backslashes so the preview is unambiguous.
    expect(preview).toContain('"C:\\\\my videos\\\\clip 1.mp4"');
    expect(parseArgvLine(preview)).toEqual(argv);
  });

  it('exposes Chinese labels for all job states and risk levels', () => {
    expect(Object.keys(JOB_STATE_LABEL)).toHaveLength(7);
    expect(Object.keys(RISK_LABEL)).toEqual(['safe', 'reencode', 'destructive']);
    expect(JOB_STATE_LABEL.repairing).toBe('AI 修复中');
  });
});
