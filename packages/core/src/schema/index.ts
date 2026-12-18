import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Media probe                                                                */
/* -------------------------------------------------------------------------- */

export const VideoStreamSummarySchema = z.object({
  index: z.number().int(),
  codec: z.string(),
  width: z.number().int(),
  height: z.number().int(),
  fps: z.number().nullable(),
  pixFmt: z.string().nullable(),
  bitDepth: z.number().int().nullable(),
  isHdr: z.boolean(),
});
export type VideoStreamSummary = z.infer<typeof VideoStreamSummarySchema>;

export const AudioStreamSummarySchema = z.object({
  index: z.number().int(),
  codec: z.string(),
  channels: z.number().int().nullable(),
  sampleRate: z.number().int().nullable(),
  language: z.string().optional(),
});
export type AudioStreamSummary = z.infer<typeof AudioStreamSummarySchema>;

export const SubtitleStreamSummarySchema = z.object({
  index: z.number().int(),
  codec: z.string(),
  isImageBased: z.boolean(),
  language: z.string().optional(),
});
export type SubtitleStreamSummary = z.infer<typeof SubtitleStreamSummarySchema>;

export const MediaProbeSummarySchema = z.object({
  path: z.string(),
  fileName: z.string(),
  ext: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  formatName: z.string(),
  durationSec: z.number().nonnegative().nullable(),
  bitRate: z.number().nonnegative().nullable(),
  videoStreams: z.array(VideoStreamSummarySchema),
  audioStreams: z.array(AudioStreamSummarySchema),
  subtitleStreams: z.array(SubtitleStreamSummarySchema),
});
export type MediaProbeSummary = z.infer<typeof MediaProbeSummarySchema>;

/* -------------------------------------------------------------------------- */
/* Hardware capabilities                                                      */
/* -------------------------------------------------------------------------- */

export const HardwareVendorSchema = z.enum(['amd', 'nvidia', 'intel', 'apple', 'vaapi']);
export type HardwareVendor = z.infer<typeof HardwareVendorSchema>;

export const HardwareCodecSchema = z.enum(['h264', 'hevc', 'av1']);
export type HardwareCodec = z.infer<typeof HardwareCodecSchema>;

export const HardwareEncoderInfoSchema = z.object({
  encoder: z.string(),
  vendor: HardwareVendorSchema,
  codec: HardwareCodecSchema,
  available: z.boolean(),
  probeLatencyMs: z.number().nonnegative().optional(),
  error: z.string().optional(),
});
export type HardwareEncoderInfo = z.infer<typeof HardwareEncoderInfoSchema>;

export const HardwareCapabilityReportSchema = z.object({
  probedAt: z.string(),
  workingEncoders: z.array(HardwareEncoderInfoSchema),
  testedEncoders: z.array(HardwareEncoderInfoSchema),
  preferredH264Encoder: z.string(),
  preferredHevcEncoder: z.string(),
});
export type HardwareCapabilityReport = z.infer<typeof HardwareCapabilityReportSchema>;

/* -------------------------------------------------------------------------- */
/* LLM providers                                                              */
/* -------------------------------------------------------------------------- */

export const ProviderKindSchema = z.enum(['openai-compatible', 'ollama', 'anthropic', 'gemini']);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ProviderConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: ProviderKindSchema,
  baseUrl: z.string().min(1),
  model: z.string().min(1),
  temperature: z.number().min(0).max(2).optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/* -------------------------------------------------------------------------- */
/* Jobs & execution plans                                                     */
/* -------------------------------------------------------------------------- */

export const RiskLevelSchema = z.enum(['safe', 'reencode', 'destructive']);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const JobSpecSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  inputIndices: z.array(z.number().int().nonnegative()).min(1),
  outputFileName: z.string().min(1),
  outputExt: z.string().min(1),
  argv: z.array(z.string()),
  riskLevel: RiskLevelSchema,
  explanation: z.string(),
});
export type JobSpec = z.infer<typeof JobSpecSchema>;

export const ExecutionPlanSchema = z.object({
  mode: z.enum(['per_file', 'merge_all']),
  summary: z.string(),
  warnings: z.array(z.string()),
  usedHardwareAccel: z.string().nullable(),
  jobs: z.array(JobSpecSchema).min(1),
});
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;

export const RepairProposalSchema = z.object({
  diagnosis: z.string(),
  fixedArgv: z.array(z.string()),
  fallbackToSoftware: z.boolean(),
  explanation: z.string(),
});
export type RepairProposal = z.infer<typeof RepairProposalSchema>;

/* -------------------------------------------------------------------------- */
/* Presets                                                                    */
/* -------------------------------------------------------------------------- */

export const PresetParameterSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['string', 'number', 'select']),
  defaultValue: z.union([z.string(), z.number()]),
  options: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});
export type PresetParameter = z.infer<typeof PresetParameterSchema>;

export const PresetTemplateSchema = z.object({
  version: z.literal('morf-preset-v1'),
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  category: z.string().min(1),
  mode: z.enum(['per_file', 'merge_all']),
  outputExt: z.string().min(1),
  outputSuffix: z.string().optional(),
  argvTemplate: z.array(z.string()).min(1),
  parameters: z.array(PresetParameterSchema),
});
export type PresetTemplate = z.infer<typeof PresetTemplateSchema>;

/* -------------------------------------------------------------------------- */
/* Queue                                                                      */
/* -------------------------------------------------------------------------- */

export const ConflictPolicySchema = z.enum(['rename', 'overwrite', 'skip']);
export type ConflictPolicy = z.infer<typeof ConflictPolicySchema>;

export const QueueJobStateSchema = z.enum([
  'queued',
  'running',
  'verifying',
  'succeeded',
  'repairing',
  'failed',
  'canceled',
]);
export type QueueJobState = z.infer<typeof QueueJobStateSchema>;

export const VerificationSummarySchema = z.object({
  outputPath: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative().nullable(),
  videoStreams: z.number().int().nonnegative(),
  audioStreams: z.number().int().nonnegative(),
  subtitleStreams: z.number().int().nonnegative(),
  valid: z.boolean(),
});
export type VerificationSummary = z.infer<typeof VerificationSummarySchema>;

export const QueueEventSchema = z.object({
  type: z.enum(['state', 'progress', 'log', 'verification', 'repair', 'error']),
  jobId: z.string().min(1),
  timestamp: z.string(),
  state: QueueJobStateSchema.optional(),
  previousState: QueueJobStateSchema.optional(),
  progress: z
    .object({
      percent: z.number().min(0).max(100).nullable(),
      fps: z.number().nullable(),
      speed: z.number().nullable(),
      bitrateKbps: z.number().nullable(),
      etaSec: z.number().nullable(),
      outTimeSec: z.number().nullable(),
      indeterminate: z.boolean(),
      done: z.boolean(),
    })
    .optional(),
  attempt: z.number().int().nonnegative().optional(),
  message: z.string().optional(),
  lines: z.array(z.string()).optional(),
  verification: VerificationSummarySchema.optional(),
});
export type QueueEvent = z.infer<typeof QueueEventSchema>;
