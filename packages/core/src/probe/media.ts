import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type {
  AudioStreamSummary,
  MediaProbeSummary,
  SubtitleStreamSummary,
  VideoStreamSummary,
} from '../schema/index.js';

const execFileAsync = promisify(execFile);

const IMAGE_FORMAT_HINTS = [
  'image2',
  'png_pipe',
  'webp_pipe',
  'jpeg_pipe',
  'mjpeg',
  'image2pipe',
  'gif',
  'apng',
  'bmp_pipe',
  'tiff_pipe',
];

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.gif',
  '.avif',
  '.ico',
]);

const IMAGE_BASED_SUBTITLE_CODECS = new Set([
  'hdmv_pgs_subtitle',
  'dvd_subtitle',
  'dvb_subtitle',
  'xsub',
]);

interface RawStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  pix_fmt?: string;
  bits_per_raw_sample?: string | number;
  bits_per_sample?: string | number;
  color_transfer?: string;
  color_primaries?: string;
  channels?: number;
  sample_rate?: string | number;
  duration?: string | number;
  tags?: { language?: string; LANGUAGE?: string };
  [key: string]: unknown;
}

interface RawFormat {
  format_name?: string;
  duration?: string | number;
  bit_rate?: string | number;
  size?: string | number;
  [key: string]: unknown;
}

interface RawProbe {
  format?: RawFormat;
  streams?: RawStream[];
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed === 'N/A') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Safely parse an FFmpeg rational frame-rate string such as `30000/1001`. */
export function parseFrameRate(fraction: unknown): number | null {
  if (typeof fraction !== 'string') return null;
  const trimmed = fraction.trim();
  if (trimmed.length === 0 || trimmed === '0/0' || trimmed === 'N/A') return null;
  const parts = trimmed.split('/');
  if (parts.length === 2) {
    const numerator = Number(parts[0]);
    const denominator = Number(parts[1]);
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
      return null;
    }
    const value = numerator / denominator;
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value * 1000) / 1000;
  }
  const direct = Number(trimmed);
  if (!Number.isFinite(direct) || direct <= 0) return null;
  return Math.round(direct * 1000) / 1000;
}

export function inferBitDepth(pixFmt: string | null, bitsPerRawSample: unknown): number | null {
  const raw = toFiniteNumber(bitsPerRawSample);
  if (raw !== null && raw > 0) return Math.round(raw);

  if (!pixFmt) return null;
  const normalized = pixFmt.toLowerCase();

  // Semipacked formats whose names contain digits that are not bit depths.
  if (normalized === 'nv12' || normalized === 'nv21') return 8;
  if (normalized.startsWith('p010')) return 10;
  if (normalized.startsWith('p016')) return 16;
  if (normalized.startsWith('p210')) return 10;
  if (normalized.startsWith('p216')) return 16;
  if (normalized.startsWith('p410')) return 10;
  if (normalized.startsWith('p416')) return 16;

  // Explicit planar/packed high-bit-depth suffixes: yuv420p10le, gbrp12le, rgb48le...
  const suffixMatch = normalized.match(/(9|10|12|14|16)(?:le|be)$/);
  if (suffixMatch?.[1]) return Number(suffixMatch[1]);
  if (normalized.startsWith('rgb48')) return 16;
  if (normalized.startsWith('rgb24') || normalized.startsWith('bgr24')) return 8;
  if (normalized.startsWith('rgba') || normalized.startsWith('bgra') || normalized.startsWith('argb') || normalized.startsWith('abgr')) return 8;
  if (normalized.startsWith('gbrp') || normalized.startsWith('gbr')) return 8;
  if (normalized.startsWith('yuv') || normalized.startsWith('yuvj') || normalized.startsWith('gray') || normalized.startsWith('y')) {
    return 8;
  }
  return null;
}

export function detectHdr(stream: RawStream): boolean {
  const transfer = String(stream.color_transfer ?? '').toLowerCase();
  const primaries = String(stream.color_primaries ?? '').toLowerCase();
  if (transfer === 'smpte2084' || transfer === 'arib-std-b67') return true;
  if (primaries === 'bt2020') return true;
  return false;
}

function normalizeDuration(raw: number | null, formatNameLower: string, extLower: string, hasVideo: boolean): number | null {
  if (raw === null || !Number.isFinite(raw) || raw < 0) return null;
  const looksLikeImage =
    IMAGE_FORMAT_HINTS.some((hint) => formatNameLower.includes(hint)) &&
    (IMAGE_EXTENSIONS.has(extLower) || !hasVideo || raw <= 0.05);
  if (looksLikeImage) return null;
  if (raw === 0 && IMAGE_EXTENSIONS.has(extLower)) return null;
  return raw;
}

export function normalizeFfprobeJson(filePath: string, sizeBytes: number, raw: unknown): MediaProbeSummary {
  const probe = (raw ?? {}) as RawProbe;
  const format: RawFormat = probe.format ?? {};
  const streams: RawStream[] = Array.isArray(probe.streams) ? probe.streams : [];

  const fileName = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
  const extWithDot = ext.length > 0 ? `.${ext}` : '';
  const formatName = typeof format.format_name === 'string' ? format.format_name : 'unknown';
  const formatNameLower = formatName.toLowerCase();

  const videoStreams: VideoStreamSummary[] = [];
  const audioStreams: AudioStreamSummary[] = [];
  const subtitleStreams: SubtitleStreamSummary[] = [];

  let firstStreamDuration: number | null = null;

  for (const stream of streams) {
    const codecType = typeof stream.codec_type === 'string' ? stream.codec_type : '';
    const codecName = typeof stream.codec_name === 'string' ? stream.codec_name : 'unknown';
    const index = typeof stream.index === 'number' ? stream.index : streams.indexOf(stream);

    const streamDuration = toFiniteNumber(stream.duration);
    if (firstStreamDuration === null && streamDuration !== null && streamDuration > 0) {
      firstStreamDuration = streamDuration;
    }

    if (codecType === 'video') {
      // Attached cover art is still a video stream in FFmpeg terms; keep it so
      // callers can decide, but report real dimensions and codec.
      const pixFmt = typeof stream.pix_fmt === 'string' ? stream.pix_fmt : null;
      const fps =
        parseFrameRate(stream.avg_frame_rate) ?? parseFrameRate(stream.r_frame_rate) ?? null;
      videoStreams.push({
        index,
        codec: codecName,
        width: toFiniteNumber(stream.width) ?? 0,
        height: toFiniteNumber(stream.height) ?? 0,
        fps,
        pixFmt,
        bitDepth: inferBitDepth(pixFmt, stream.bits_per_raw_sample ?? stream.bits_per_sample),
        isHdr: detectHdr(stream),
      });
    } else if (codecType === 'audio') {
      const language =
        typeof stream.tags?.language === 'string'
          ? stream.tags.language
          : typeof stream.tags?.LANGUAGE === 'string'
            ? stream.tags.LANGUAGE
            : undefined;
      const audio: AudioStreamSummary = {
        index,
        codec: codecName,
        channels: toFiniteNumber(stream.channels),
        sampleRate: toFiniteNumber(stream.sample_rate),
      };
      if (language !== undefined && language.length > 0) audio.language = language;
      audioStreams.push(audio);
    } else if (codecType === 'subtitle') {
      const language =
        typeof stream.tags?.language === 'string'
          ? stream.tags.language
          : typeof stream.tags?.LANGUAGE === 'string'
            ? stream.tags.LANGUAGE
            : undefined;
      const subtitle: SubtitleStreamSummary = {
        index,
        codec: codecName,
        isImageBased: IMAGE_BASED_SUBTITLE_CODECS.has(codecName.toLowerCase()),
      };
      if (language !== undefined && language.length > 0) subtitle.language = language;
      subtitleStreams.push(subtitle);
    }
  }

  const formatDuration = toFiniteNumber(format.duration);
  const candidateDuration = formatDuration ?? firstStreamDuration;
  const durationSec = normalizeDuration(
    candidateDuration,
    formatNameLower,
    extWithDot,
    videoStreams.length > 0,
  );

  const bitRate = toFiniteNumber(format.bit_rate);

  return {
    path: filePath,
    fileName,
    ext,
    sizeBytes: Math.max(0, Math.round(sizeBytes)),
    formatName,
    durationSec,
    bitRate: bitRate !== null && bitRate >= 0 ? Math.round(bitRate) : null,
    videoStreams,
    audioStreams,
    subtitleStreams,
  };
}

/**
 * Probe a media file with ffprobe and normalize the result.
 */
export async function probeMedia(ffprobePath: string, filePath: string): Promise<MediaProbeSummary> {
  const resolved = path.resolve(filePath);
  const fileStat = await stat(resolved);
  const { stdout } = await execFileAsync(
    ffprobePath,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', resolved],
    {
      shell: false,
      windowsHide: true,
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`ffprobe returned invalid JSON for "${resolved}": ${(error as Error).message}`);
  }
  return normalizeFfprobeJson(resolved, fileStat.size, parsed);
}
