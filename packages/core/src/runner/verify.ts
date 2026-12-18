import { stat } from 'node:fs/promises';

import type { MediaProbeSummary, VerificationSummary } from '../schema/index.js';
import { probeMedia } from '../probe/media.js';

export interface VerifyOutputResult {
  valid: boolean;
  summary: VerificationSummary | null;
  probe: MediaProbeSummary | null;
  reason: string | null;
}

const IMAGE_FORMAT_HINTS = ['image2', 'png_pipe', 'webp_pipe', 'jpeg_pipe', 'mjpeg', 'image2pipe', 'gif', 'apng'];

function isImageLike(probe: MediaProbeSummary): boolean {
  const format = probe.formatName.toLowerCase();
  if (IMAGE_FORMAT_HINTS.some((hint) => format.includes(hint))) return true;
  return (
    probe.videoStreams.length > 0 &&
    probe.audioStreams.length === 0 &&
    probe.durationSec === null
  );
}

/**
 * Verify an FFmpeg output file: it exists, is non-empty, and probes cleanly
 * with at least one valid stream (or a valid image format).
 */
export async function verifyOutputMedia(ffprobePath: string, outputPath: string): Promise<VerifyOutputResult> {
  let sizeBytes: number;
  try {
    const info = await stat(outputPath);
    if (!info.isFile()) {
      return { valid: false, summary: null, probe: null, reason: 'Output path is not a file.' };
    }
    sizeBytes = info.size;
  } catch {
    return { valid: false, summary: null, probe: null, reason: 'Output file does not exist.' };
  }

  if (sizeBytes <= 0) {
    return { valid: false, summary: null, probe: null, reason: 'Output file is empty.' };
  }

  let probe: MediaProbeSummary;
  try {
    probe = await probeMedia(ffprobePath, outputPath);
  } catch (error) {
    return {
      valid: false,
      summary: null,
      probe: null,
      reason: `ffprobe failed on output: ${(error as Error).message}`,
    };
  }

  const hasStreams =
    probe.videoStreams.length > 0 || probe.audioStreams.length > 0 || probe.subtitleStreams.length > 0;
  const hasValidVideo = probe.videoStreams.some((stream) => stream.width > 0 && stream.height > 0);
  const valid = hasStreams && (hasValidVideo || probe.audioStreams.length > 0 || probe.subtitleStreams.length > 0 || isImageLike(probe));

  const summary: VerificationSummary = {
    outputPath,
    sizeBytes,
    durationSec: probe.durationSec,
    videoStreams: probe.videoStreams.length,
    audioStreams: probe.audioStreams.length,
    subtitleStreams: probe.subtitleStreams.length,
    valid,
  };

  return {
    valid,
    summary,
    probe,
    reason: valid ? null : 'Output has no valid media streams.',
  };
}
