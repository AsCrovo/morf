import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { normalizeFfprobeJson, parseFrameRate, inferBitDepth, detectHdr } from '../src/probe/media.js';

function baseRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    streams: [
      {
        index: 0,
        codec_type: 'video',
        codec_name: 'h264',
        width: 1920,
        height: 1080,
        avg_frame_rate: '30000/1001',
        r_frame_rate: '30000/1001',
        pix_fmt: 'yuv420p',
        bits_per_raw_sample: '8',
        color_transfer: 'bt709',
        color_primaries: 'bt709',
      },
      {
        index: 1,
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 2,
        sample_rate: '48000',
        tags: { language: 'eng' },
      },
    ],
    format: {
      format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      duration: '12.345',
      bit_rate: '2500000',
    },
    ...overrides,
  };
}

describe('normalizeFfprobeJson', () => {
  it('normalizes a normal H.264/AAC video file', () => {
    const summary = normalizeFfprobeJson('D:\\media\\clip.mp4', 4096, baseRaw());
    expect(summary.path).toBe(path.resolve('D:\\media\\clip.mp4'));
    expect(summary.fileName).toBe('clip.mp4');
    expect(summary.ext).toBe('mp4');
    expect(summary.sizeBytes).toBe(4096);
    expect(summary.formatName).toBe('mov,mp4,m4a,3gp,3g2,mj2');
    expect(summary.durationSec).toBeCloseTo(12.345, 3);
    expect(summary.bitRate).toBe(2_500_000);
    expect(summary.videoStreams).toHaveLength(1);
    expect(summary.videoStreams[0]).toMatchObject({
      index: 0,
      codec: 'h264',
      width: 1920,
      height: 1080,
      fps: 29.97,
      pixFmt: 'yuv420p',
      bitDepth: 8,
      isHdr: false,
    });
    expect(summary.audioStreams).toHaveLength(1);
    expect(summary.audioStreams[0]).toMatchObject({
      index: 1,
      codec: 'aac',
      channels: 2,
      sampleRate: 48000,
      language: 'eng',
    });
    expect(summary.subtitleStreams).toEqual([]);
  });

  it('detects 10-bit HDR (PQ / bt2020) video', () => {
    const raw = baseRaw({
      streams: [
        {
          index: 0,
          codec_type: 'video',
          codec_name: 'hevc',
          width: 3840,
          height: 2160,
          avg_frame_rate: '24000/1001',
          r_frame_rate: '24000/1001',
          pix_fmt: 'yuv420p10le',
          color_transfer: 'smpte2084',
          color_primaries: 'bt2020',
        },
      ],
    });
    const summary = normalizeFfprobeJson('/media/hdr.mkv', 123, raw);
    const stream = summary.videoStreams[0];
    expect(stream).toBeDefined();
    expect(stream?.bitDepth).toBe(10);
    expect(stream?.isHdr).toBe(true);
    expect(stream?.width).toBe(3840);
    expect(stream?.codec).toBe('hevc');
  });

  it('reports durationSec: null for a single image (never fakes a number)', () => {
    const raw = {
      streams: [
        {
          index: 0,
          codec_type: 'video',
          codec_name: 'png',
          width: 640,
          height: 480,
          avg_frame_rate: '0/0',
          r_frame_rate: '0/0',
          pix_fmt: 'rgba',
        },
      ],
      format: { format_name: 'png_pipe', duration: '0.000000', size: '1024' },
    };
    const summary = normalizeFfprobeJson('/media/photo.png', 1024, raw);
    expect(summary.durationSec).toBeNull();
    expect(summary.videoStreams[0]?.fps).toBeNull();
    expect(summary.videoStreams[0]?.width).toBe(640);
  });

  it('returns durationSec: null when duration is missing or NaN', () => {
    const missing = normalizeFfprobeJson('/media/audio.flac', 10, {
      streams: [{ index: 0, codec_type: 'audio', codec_name: 'flac', channels: 2, sample_rate: 44100 }],
      format: { format_name: 'flac' },
    });
    expect(missing.durationSec).toBeNull();

    const nan = normalizeFfprobeJson('/media/broken.mp4', 10, {
      streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 100, height: 100 }],
      format: { format_name: 'mp4', duration: 'N/A' },
    });
    expect(nan.durationSec).toBeNull();
  });

  it('marks PGS / DVD / DVB image-based subtitles vs text subtitles', () => {
    const raw = baseRaw({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000', tags: { language: 'eng' } },
        { index: 2, codec_type: 'audio', codec_name: 'ac3', channels: 6, sample_rate: '48000', tags: { language: 'jpn' } },
        { index: 3, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' } },
        { index: 4, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'fra' } },
      ],
    });
    const summary = normalizeFfprobeJson('/media/movie.mkv', 999, raw);
    expect(summary.subtitleStreams).toHaveLength(2);
    expect(summary.subtitleStreams[0]).toMatchObject({ index: 3, codec: 'hdmv_pgs_subtitle', isImageBased: true, language: 'eng' });
    expect(summary.subtitleStreams[1]).toMatchObject({ index: 4, codec: 'subrip', isImageBased: false, language: 'fra' });
  });

  it('keeps multiple audio streams with languages', () => {
    const summary = normalizeFfprobeJson('/media/multi.mkv', 999, baseRaw());
    expect(summary.audioStreams).toHaveLength(1);
  });

  it('is safe against fractional fps 0/0 and garbled frames', () => {
    expect(parseFrameRate('0/0')).toBeNull();
    expect(parseFrameRate('30000/1001')).toBe(29.97);
    expect(parseFrameRate('24/1')).toBe(24);
    expect(parseFrameRate('N/A')).toBeNull();
    expect(parseFrameRate('abc')).toBeNull();
    expect(parseFrameRate('')).toBeNull();
    expect(parseFrameRate(undefined)).toBeNull();

    const raw = baseRaw({
      streams: [
        {
          index: 0,
          codec_type: 'video',
          codec_name: 'mjpeg',
          width: 100,
          height: 100,
          avg_frame_rate: '0/0',
          r_frame_rate: '0/0',
        },
      ],
      format: { format_name: 'matroska,webm', duration: '3.0' },
    });
    const summary = normalizeFfprobeJson('/media/file.mkv', 1, raw);
    expect(summary.videoStreams[0]?.fps).toBeNull();
    expect(summary.durationSec).toBeCloseTo(3.0, 6);
  });

  it('infers bit depth from pix_fmt suffix and bits_per_raw_sample', () => {
    expect(inferBitDepth('yuv420p10le', undefined)).toBe(10);
    expect(inferBitDepth('yuv422p12le', undefined)).toBe(12);
    expect(inferBitDepth('yuv420p', undefined)).toBe(8);
    expect(inferBitDepth('nv12', undefined)).toBe(8);
    expect(inferBitDepth('yuv420p10le', '12')).toBe(12);
    expect(inferBitDepth(null, undefined)).toBeNull();
  });

  it('detects HDR via color_transfer or bt2020 primaries', () => {
    expect(detectHdr({ color_transfer: 'smpte2084' })).toBe(true);
    expect(detectHdr({ color_transfer: 'arib-std-b67' })).toBe(true);
    expect(detectHdr({ color_primaries: 'bt2020' })).toBe(true);
    expect(detectHdr({ color_transfer: 'bt709', color_primaries: 'bt709' })).toBe(false);
    expect(detectHdr({})).toBe(false);
  });
});
