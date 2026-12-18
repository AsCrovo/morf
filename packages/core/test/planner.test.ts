import { describe, expect, it } from 'vitest';

import { extractJsonObject, generatePlan } from '../src/planner/index.js';
import { buildPlannerMessages, PLANNER_SYSTEM_PROMPT } from '../src/planner/prompt.js';
import type { GenerateStructuredRequest, LLMClient } from '../src/planner/providers.js';
import type {
  ExecutionPlan,
  HardwareCapabilityReport,
  MediaProbeSummary,
} from '../src/schema/index.js';
import { ExecutionPlanSchema } from '../src/schema/index.js';

const files: MediaProbeSummary[] = [
  {
    path: 'D:\\media\\holiday.mkv',
    fileName: 'holiday.mkv',
    ext: 'mkv',
    sizeBytes: 2_000_000,
    formatName: 'matroska,webm',
    durationSec: 120,
    bitRate: 4_000_000,
    videoStreams: [
      { index: 0, codec: 'hevc', width: 3840, height: 2160, fps: 23.976, pixFmt: 'yuv420p10le', bitDepth: 10, isHdr: true },
    ],
    audioStreams: [{ index: 1, codec: 'dts', channels: 6, sampleRate: 48000, language: 'eng' }],
    subtitleStreams: [{ index: 2, codec: 'hdmv_pgs_subtitle', isImageBased: true, language: 'eng' }],
  },
];

const hardware: HardwareCapabilityReport = {
  probedAt: '2026-01-01T00:00:00.000Z',
  workingEncoders: [
    { encoder: 'h264_amf', vendor: 'amd', codec: 'h264', available: true, probeLatencyMs: 120 },
    { encoder: 'hevc_amf', vendor: 'amd', codec: 'hevc', available: true, probeLatencyMs: 140 },
  ],
  testedEncoders: [
    { encoder: 'h264_amf', vendor: 'amd', codec: 'h264', available: true, probeLatencyMs: 120 },
    { encoder: 'hevc_amf', vendor: 'amd', codec: 'hevc', available: true, probeLatencyMs: 140 },
    { encoder: 'h264_nvenc', vendor: 'nvidia', codec: 'h264', available: false, error: 'No capable devices found' },
  ],
  preferredH264Encoder: 'h264_amf',
  preferredHevcEncoder: 'hevc_amf',
};

const validPlan: ExecutionPlan = {
  mode: 'per_file',
  summary: 'Convert holiday.mkv to an editing-compatible MP4.',
  warnings: ['10-bit HDR converted to 8-bit SDR.'],
  usedHardwareAccel: null,
  jobs: [
    {
      id: 'job-1',
      title: 'Editing MP4',
      inputIndices: [0],
      outputFileName: 'holiday_editing.mp4',
      outputExt: 'mp4',
      argv: [
        '-i',
        '{{INPUT_0}}',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-c:v',
        'libx264',
        '-crf',
        '20',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '{{OUTPUT}}',
      ],
      riskLevel: 'reencode',
      explanation: 'Converts HEVC 10-bit HDR to 8-bit H.264 + AAC.',
    },
  ],
};

function mockClient(responder: (request: GenerateStructuredRequest<unknown>, callIndex: number) => unknown): LLMClient & { calls: GenerateStructuredRequest<unknown>[] } {
  const calls: GenerateStructuredRequest<unknown>[] = [];
  return {
    calls,
    async generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<T> {
      calls.push(request as GenerateStructuredRequest<unknown>);
      return responder(request as GenerateStructuredRequest<unknown>, calls.length - 1) as T;
    },
  };
}

describe('extractJsonObject', () => {
  it('extracts plain JSON', () => {
    expect(extractJsonObject('{"a":1,"b":"x"}')).toBe('{"a":1,"b":"x"}');
  });

  it('extracts JSON from markdown code fences', () => {
    const fenced = 'Here you go:\n```json\n{"a":1,"nested":{"b":2}}\n```\nThanks!';
    expect(JSON.parse(extractJsonObject(fenced))).toEqual({ a: 1, nested: { b: 2 } });
  });

  it('extracts JSON surrounded by prose when not fenced', () => {
    const text = 'Sure, the plan is {"mode":"per_file","x":"a}b{c"} and that is it.';
    expect(JSON.parse(extractJsonObject(text))).toEqual({ mode: 'per_file', x: 'a}b{c' });
  });

  it('throws when no JSON object exists', () => {
    expect(() => extractJsonObject('no json here')).toThrow();
  });
});

describe('planner prompt content', () => {
  it('includes media probe summaries, hardware report, and AMF encoder rules', () => {
    const messages = buildPlannerMessages({ files, hardware, userPrompt: 'Make an editing MP4' });
    expect(messages).toHaveLength(2);
    const system = messages[0]?.content ?? '';
    const user = messages[1]?.content ?? '';

    expect(system).toBe(PLANNER_SYSTEM_PROMPT);
    expect(system).toContain('-rc cqp');
    expect(system).toContain('h264_amf');
    expect(system).toContain('h264_nvenc');
    expect(system).toContain('NEVER pass -crf');
    expect(system).toContain('setpts');
    expect(system).toContain('atempo');
    expect(system).toContain('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    expect(system).toContain('palettegen');
    expect(system).toContain('{{INPUT_0}}');
    expect(system).toContain('{{OUTPUT}}');

    expect(user).toContain('[0] holiday.mkv');
    expect(user).toContain('codec=hevc');
    expect(user).toContain('3840x2160');
    expect(user).toContain('bitDepth=10');
    expect(user).toContain('isHdr=true');
    expect(user).toContain('audio stream #1: codec=dts');
    expect(user).toContain('subtitle stream #2: codec=hdmv_pgs_subtitle imageBased=true');
    expect(user).toContain('Working encoders'.toUpperCase());
    expect(user).toContain('h264_amf (vendor=amd codec=h264');
    expect(user).toContain('h264_nvenc');
    expect(user).toContain('UNAVAILABLE ENCODERS');
    expect(user).toContain('Make an editing MP4');
  });
});

describe('generatePlan', () => {
  it('returns a validated plan from a mock client', async () => {
    const client = mockClient(() => validPlan);
    const plan = await generatePlan(client, { files, hardware, userPrompt: 'Make an editing MP4' });
    expect(client.calls).toHaveLength(1);
    expect(plan).toEqual(validPlan);
    expect(ExecutionPlanSchema.parse(plan)).toEqual(validPlan);
  });

  it('returns a validated plan when provider returns a JSON string with fences', async () => {
    const client = mockClient(() => `\`\`\`json\n${JSON.stringify(validPlan)}\n\`\`\``);
    const plan = await generatePlan(client, { files, hardware, userPrompt: 'Make an editing MP4' });
    expect(plan.mode).toBe('per_file');
    expect(plan.jobs[0]?.argv).toContain('{{OUTPUT}}');
  });

  it('retries once with the Zod error when the first response is invalid', async () => {
    const client = mockClient((_request, callIndex) => {
      if (callIndex === 0) {
        return { mode: 'per_file', summary: 'bad' }; // missing required fields
      }
      return validPlan;
    });
    const plan = await generatePlan(client, { files, hardware, userPrompt: 'Make an editing MP4' });
    expect(client.calls).toHaveLength(2);
    expect(plan).toEqual(validPlan);
    const retryMessages = client.calls[1]?.messages ?? [];
    const correction = retryMessages[retryMessages.length - 1]?.content ?? '';
    expect(correction).toContain('previous response was invalid');
    expect(correction).toMatch(/jobs|Required|invalid_type/i);
  });

  it('fails after the single retry is exhausted', async () => {
    const client = mockClient(() => ({ mode: 'per_file' }));
    await expect(generatePlan(client, { files, hardware, userPrompt: 'Make an editing MP4' })).rejects.toThrow(
      /Failed to produce a valid ExecutionPlan/,
    );
    expect(client.calls).toHaveLength(2);
  });

  it('retries when the provider throws on the first call and succeeds on retry', async () => {
    const client = mockClient((_request, callIndex) => {
      if (callIndex === 0) throw new Error('temporary network error');
      return validPlan;
    });
    const plan = await generatePlan(client, { files, hardware, userPrompt: 'Make an editing MP4' });
    expect(plan).toEqual(validPlan);
    expect(client.calls).toHaveLength(2);
  });

  it('rejects a plan whose argv omits placeholders (schema-level rules live in guard) but accepts schema', async () => {
    const noPlaceholder: ExecutionPlan = {
      ...validPlan,
      jobs: [{ ...validPlan.jobs[0]!, argv: ['-i', 'C:\\abs.mp4', 'out.mp4'] }],
    };
    const client = mockClient(() => noPlaceholder);
    // Planner validates schema shape only; guard enforces placeholder policy.
    const plan = await generatePlan(client, { files, hardware, userPrompt: 'x' });
    expect(plan.jobs[0]?.argv).toEqual(['-i', 'C:\\abs.mp4', 'out.mp4']);
  });
});
