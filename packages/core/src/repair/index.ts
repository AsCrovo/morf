import { buildRepairMessages } from '../planner/prompt.js';
import { extractJsonObject } from '../planner/index.js';
import type { LLMClient } from '../planner/providers.js';
import type {
  HardwareCapabilityReport,
  JobSpec,
  MediaProbeSummary,
  RepairProposal,
} from '../schema/index.js';
import { RepairProposalSchema } from '../schema/index.js';

/** Lines that are banner / configuration noise rather than actionable errors. */
const NOISE_PATTERNS: RegExp[] = [
  /^\s*ffmpeg version\b/i,
  /^\s*ffprobe version\b/i,
  /^\s*built with\b/i,
  /^\s*configuration:/i,
  /^\s*lib(?:av|sw|postproc)[a-z0-9_]*\s+\d/i,
  /^\s*--?enable-/i,
  /^\s*$/,
  /^\[?\s*(?:mov|mp4|matroska|avi|image2|webm|flv|mpegts)\s*@\s*[0-9a-fx]+\]?\s*(?:Estimating duration|fps,|Stream mapping:|Press \[q\])/i,
  /^\s*Stream mapping:/i,
  /^\s*Stream #\d+:\d+/i,
  /^\s*Press \[q\] to stop/i,
  /^\s*frame=\s*\d+/,
  /^\s*size=\s*\d+/,
  /^\s*video:\s*\d+kB audio:\s*\d+kB/i,
  /^\s*Input #\d+/i,
  /^\s*Output #\d+/i,
  /^\s*Metadata:/i,
  /^\s+(?:encoder|handler_name|vendor_id|major_brand|minor_version|compatible_brands|creation_time|duration|bitrate|title|language|rotate|displaymatrix|comment)\s*:/i,
];

/**
 * Strip FFmpeg banner/configuration noise and repetitive progress lines,
 * keeping at most the last `maxLines` meaningful lines (default 40).
 */
export function cleanStderr(rawStderr: string, maxLines = 40): string {
  const limit = Math.max(1, Math.floor(maxLines));
  const lines = rawStderr.split(/\r?\n/);
  const meaningful: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (line.trim().length === 0) continue;
    if (NOISE_PATTERNS.some((pattern) => pattern.test(line))) continue;
    meaningful.push(line.length > 400 ? `${line.slice(0, 397)}...` : line);
  }

  // Collapse consecutive identical lines (repetitive warnings).
  const deduped: string[] = [];
  for (const line of meaningful) {
    if (deduped.length > 0 && deduped[deduped.length - 1] === line) continue;
    deduped.push(line);
  }

  return deduped.slice(-limit).join('\n');
}

export interface ProposeRepairContext {
  job: JobSpec;
  resolvedArgv: string[];
  rawStderr: string;
  inputs: MediaProbeSummary[];
  hardware: HardwareCapabilityReport;
}

function summarizeInputs(inputs: MediaProbeSummary[]): string {
  if (inputs.length === 0) return '(none)';
  return inputs
    .map((file, index) => {
      const video = file.videoStreams
        .map(
          (s) =>
            `v#${s.index}:${s.codec} ${s.width}x${s.height} pixFmt=${s.pixFmt ?? '?'} bitDepth=${
              s.bitDepth ?? '?'
            } hdr=${s.isHdr}`,
        )
        .join(', ');
      const audio = file.audioStreams
        .map((s) => `a#${s.index}:${s.codec} ch=${s.channels ?? '?'} rate=${s.sampleRate ?? '?'}`)
        .join(', ');
      const subs = file.subtitleStreams
        .map((s) => `s#${s.index}:${s.codec} imageBased=${s.isImageBased}`)
        .join(', ');
      return `[${index}] ${file.fileName} format=${file.formatName} durationSec=${
        file.durationSec === null ? 'null' : file.durationSec
      } | video: ${video || 'none'} | audio: ${audio || 'none'} | subtitles: ${subs || 'none'}`;
    })
    .join('\n');
}

function summarizeHardware(hardware: HardwareCapabilityReport): string {
  const working = hardware.workingEncoders.map((enc) => `${enc.encoder}(${enc.vendor}/${enc.codec})`).join(', ');
  const failed = hardware.testedEncoders
    .filter((enc) => !enc.available)
    .map((enc) => `${enc.encoder}${enc.error ? `: ${enc.error}` : ''}`)
    .join('; ');
  return [
    `preferredH264=${hardware.preferredH264Encoder}`,
    `preferredHevc=${hardware.preferredHevcEncoder}`,
    `working=${working || '(none)'}`,
    `unavailable=${failed || '(none)'}`,
  ].join('\n');
}

/**
 * Ask the LLM to diagnose an FFmpeg failure and propose a corrected argv.
 */
export async function proposeRepair(client: LLMClient, context: ProposeRepairContext): Promise<RepairProposal> {
  const cleanedStderr = cleanStderr(context.rawStderr, 40);
  const messages = buildRepairMessages({
    rawStderr: cleanedStderr || '(no stderr captured)',
    jobArgv: context.resolvedArgv,
    jobTitle: context.job.title,
    inputSummaries: summarizeInputs(context.inputs),
    hardwareSummary: summarizeHardware(context.hardware),
  });

  const result = await client.generateStructured<unknown>({
    messages,
    schema: RepairProposalSchema,
    schemaName: 'morf_repair_proposal',
    schemaDescription: 'A proposed repair for a failed FFmpeg job',
  });

  if (typeof result === 'string') {
    return RepairProposalSchema.parse(JSON.parse(extractJsonObject(result)));
  }
  return RepairProposalSchema.parse(result);
}
