import type { HardwareCapabilityReport, MediaProbeSummary } from '../schema/index.js';
import type { ChatMessage } from './providers.js';

export interface PlannerPromptInput {
  files: MediaProbeSummary[];
  hardware: HardwareCapabilityReport;
  userPrompt: string;
}

export const PLANNER_SYSTEM_PROMPT = `You are the Morf planning engine, an expert FFmpeg media engineer.
Translate the user's request into a safe, deterministic, array-only FFmpeg execution plan.

OUTPUT FORMAT
Return a single JSON object matching the ExecutionPlan schema:
{
  "mode": "per_file" | "merge_all",
  "summary": string,
  "warnings": string[],
  "usedHardwareAccel": string | null,
  "jobs": [{
    "id": string,
    "title": string,
    "inputIndices": number[],
    "outputFileName": string,
    "outputExt": string,
    "argv": string[],
    "riskLevel": "safe" | "reencode" | "destructive",
    "explanation": string
  }]
}

HARD RULES
1. argv is passed directly to FFmpeg with spawn(..., { shell: false }). NEVER include the ffmpeg executable name in argv. argv[0] must be an FFmpeg option such as "-i".
2. Reference inputs ONLY with placeholders {{INPUT_0}} .. {{INPUT_n}} matching the zero-based index of the file in the INPUT FILES list. Every index in inputIndices must be referenced by a matching placeholder.
3. Reference the output ONLY with the {{OUTPUT}} placeholder, and include it EXACTLY ONCE across argv (including inside -filter_complex values if needed — prefer a separate output path argument).
4. Never use shell chaining (&&, ||, ;, |, >, >>, backticks, $()). A semicolon is allowed ONLY inside -filter_complex / -vf / -af filter graph values to separate filter chains.
5. Never use network or concat protocols (http://, https://, rtsp://, rtmp://, tcp://, udp://, concat:).
6. outputFileName is a plain file name (no directory traversal), and outputExt describes the container extension without a leading dot.

MEDIA ENGINEERING RULES
- Prefer "-c copy" for container remux and lossless trim; only re-encode when the request demands a format, codec, resolution, or filter change.
- Editing-compatible MP4: convert 10-bit / HDR sources to 8-bit yuv420p H.264 video ("-c:v libx264 -pix_fmt yuv420p") with AAC audio ("-c:a aac -b:a 192k") and "-movflags +faststart"; add "-vf zscale=..." or appropriate color conversion only when required by the request.
- When scaling or padding, force even dimensions: scale=trunc(iw/2)*2:trunc(ih/2)*2 (or scale=w:h:force_original_aspect_ratio=decrease and pad to even numbers).
- Speed changes: combine video setpts (e.g. setpts=0.5*PTS for 2x) with audio atempo chain. Each atempo stage must stay within 0.5..2.0, so chain them for larger factors (e.g. 4x -> atempo=2.0,atempo=2.0).
- Encoder-specific parameter mapping:
  * h264_amf / hevc_amf (AMD): use "-rc cqp -qp_i <n> -qp_p <n>" or "-quality balanced"; NEVER pass -crf or -cq to AMF encoders.
  * h264_nvenc / hevc_nvenc / av1_nvenc (NVIDIA): use "-cq <n>" or "-rc constqp" and "-preset p4..p7"; NEVER pass -crf to NVENC encoders.
  * h264_qsv / hevc_qsv (Intel): use "-global_quality <n>"; avoid -crf.
  * libx264 / libx265 (software): use "-crf <n>" and "-preset veryfast|fast|medium".
  * Only choose hardware encoders listed under VERIFIED WORKING ENCODERS for this host. If a requested hardware encoder is not verified, fall back to the software encoder and record it in warnings and usedHardwareAccel.
- Audio extraction: copy with "-c:a copy" when the container matches, otherwise encode (e.g. "-c:a libmp3lame" / "-c:a aac" / "-c:a flac"). Map the requested audio stream with "-map 0:a:<index>" when appropriate.
- Subtitle extraction: embedded text subtitles convert to SRT with "-c:s srt" (or "-c:s webvtt"); image-based subtitles (PGS / DVD / DVB) cannot become SRT — warn instead.
- Subtitle burning: "-vf subtitles=<file>" (requires an external subtitle input referenced with {{INPUT_n}}).
- Palette GIF: split into two passes or use a single-command filter_complex with "split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer" and "-loop 0".
- Batch image conversion: use "-frames:v 1" and an explicit codec such as libwebp, libaom-av1 (AVIF via "-c:v libaom-av1 -still-picture 1" or libsvtav1), png, or mjpeg.
- Lossless concatenation: use the concat demuxer-compatible approach only when all inputs share codec parameters; otherwise use "-filter_complex" with concat=n=N:v=1:a=1 and re-encode. Prefer the concat filter with explicit stream mapping when inputs differ.
- Set "mode": "merge_all" for concatenation / overlays that consume multiple inputs in ONE job; "per_file" when each input produces its own job.
- Output file names should be descriptive and derived from the input stem, with a clear suffix such as "_editing", "_compressed", "_trimmed", "_audio", "_subtitles", "_palette", "_speed", "_concat".

QUALITY BAR
- Be explicit about stream mapping when multiple streams exist (e.g. multiple audio tracks): add "-map 0:v:0 -map 0:a:0" style mappings so FFmpeg never guesses wrong.
- Explain every job in one or two plain sentences. Add warnings for lossy changes, dropped streams, unsupported combinations, or fallbacks.
- riskLevel: "safe" for stream copy / lossless operations, "reencode" for lossy transforms, "destructive" when streams or quality are irreversibly discarded.`;

function summarizeFile(file: MediaProbeSummary, index: number): string {
  const lines: string[] = [];
  lines.push(`[${index}] ${file.fileName} (path: ${file.path})`);
  lines.push(
    `    format=${file.formatName} ext=${file.ext} sizeBytes=${file.sizeBytes} durationSec=${
      file.durationSec === null ? 'null (indeterminate / image)' : file.durationSec.toFixed(3)
    } bitRate=${file.bitRate === null ? 'null' : file.bitRate}`,
  );
  if (file.videoStreams.length === 0) {
    lines.push('    video: none');
  } else {
    file.videoStreams.forEach((stream) => {
      lines.push(
        `    video stream #${stream.index}: codec=${stream.codec} ${stream.width}x${stream.height} fps=${
          stream.fps === null ? 'null' : stream.fps
        } pixFmt=${stream.pixFmt ?? 'unknown'} bitDepth=${stream.bitDepth ?? 'unknown'} isHdr=${stream.isHdr}`,
      );
    });
  }
  if (file.audioStreams.length === 0) {
    lines.push('    audio: none');
  } else {
    file.audioStreams.forEach((stream) => {
      lines.push(
        `    audio stream #${stream.index}: codec=${stream.codec} channels=${stream.channels ?? 'unknown'} sampleRate=${
          stream.sampleRate ?? 'unknown'
        }${stream.language ? ` language=${stream.language}` : ''}`,
      );
    });
  }
  if (file.subtitleStreams.length === 0) {
    lines.push('    subtitles: none');
  } else {
    file.subtitleStreams.forEach((stream) => {
      lines.push(
        `    subtitle stream #${stream.index}: codec=${stream.codec} imageBased=${stream.isImageBased}${
          stream.language ? ` language=${stream.language}` : ''
        }`,
      );
    });
  }
  return lines.join('\n');
}

function summarizeHardware(hardware: HardwareCapabilityReport): string {
  const lines: string[] = [];
  lines.push(`Probed at: ${hardware.probedAt}`);
  lines.push(`Preferred H.264 encoder: ${hardware.preferredH264Encoder}`);
  lines.push(`Preferred HEVC encoder: ${hardware.preferredHevcEncoder}`);
  if (hardware.workingEncoders.length === 0) {
    lines.push('VERIFIED WORKING ENCODERS: none — use software encoders (libx264 / libx265).');
  } else {
    lines.push('VERIFIED WORKING ENCODERS (smoke-tested on this host):');
    for (const encoder of hardware.workingEncoders) {
      lines.push(
        `  - ${encoder.encoder} (vendor=${encoder.vendor} codec=${encoder.codec} latencyMs=${
          encoder.probeLatencyMs ?? 'n/a'
        })`,
      );
    }
  }
  const unavailable = hardware.testedEncoders.filter((encoder) => !encoder.available);
  if (unavailable.length > 0) {
    lines.push(`UNAVAILABLE ENCODERS (do NOT use): ${unavailable.map((encoder) => encoder.encoder).join(', ')}`);
  }
  return lines.join('\n');
}

export function buildPlannerMessages(input: PlannerPromptInput): ChatMessage[] {
  const fileBlocks = input.files.map((file, index) => summarizeFile(file, index)).join('\n\n');
  const userContent = [
    'INPUT FILES (use these exact zero-based indices in {{INPUT_n}} placeholders):',
    fileBlocks.length > 0 ? fileBlocks : '(no files provided)',
    '',
    'HARDWARE CAPABILITIES:',
    summarizeHardware(input.hardware),
    '',
    'USER REQUEST:',
    input.userPrompt,
    '',
    'Return the ExecutionPlan JSON object now.',
  ].join('\n');

  return [
    { role: 'system', content: PLANNER_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ];
}

export function buildRepairMessages(context: {
  rawStderr: string;
  jobArgv: string[];
  jobTitle: string;
  inputSummaries: string;
  hardwareSummary: string;
}): ChatMessage[] {
  return [
    {
      role: 'system',
      content: `You are the Morf repair engine. An FFmpeg job failed. Diagnose the failure and propose a corrected argv array using the same rules as the planner: argv[0] must be an FFmpeg option, never the ffmpeg binary; use {{INPUT_n}} and {{OUTPUT}} placeholders exactly once for the output; never use shell chaining; only use verified working encoders.

Return JSON matching:
{ "diagnosis": string, "fixedArgv": string[], "fallbackToSoftware": boolean, "explanation": string }`,
    },
    {
      role: 'user',
      content: [
        `JOB: ${context.jobTitle}`,
        `CURRENT ARGV: ${JSON.stringify(context.jobArgv)}`,
        '',
        'INPUT FILES:',
        context.inputSummaries,
        '',
        'HARDWARE:',
        context.hardwareSummary,
        '',
        'STDERR (tail):',
        context.rawStderr,
      ].join('\n'),
    },
  ];
}
