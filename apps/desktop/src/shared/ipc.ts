/**
 * Typed shared IPC contract: Zod input schemas plus channel/DTO re-exports.
 *
 * Runtime values that the sandboxed preload or the browser renderer need live
 * in `./channels` (dependency-free). This module adds Zod validation used by
 * the main process and tests.
 */
import { z } from 'zod';

import {
  ConflictPolicySchema,
  ExecutionPlanSchema,
  MediaProbeSummarySchema,
  PresetTemplateSchema,
  ProviderConfigSchema,
} from '@morf/core';

import type { IpcResult } from './channels';

export * from './channels';
export { ConflictPolicySchema };

/* -------------------------------------------------------------------------- */
/* Result envelope helpers                                                    */
/* -------------------------------------------------------------------------- */

export function ipcOk<T>(data: T): IpcResult<T> {
  return { ok: true, data };
}

export function ipcErr<T = never>(code: string, message: string): IpcResult<T> {
  return { ok: false, error: { code, message } };
}

/* -------------------------------------------------------------------------- */
/* Config & settings schemas                                                  */
/* -------------------------------------------------------------------------- */

export const OutputDirModeSchema = z.enum(['same-dir-subfolder', 'custom']);
export const ExecutionModeSchema = z.enum(['confirm', 'auto']);
export const ThemeModeSchema = z.enum(['dark', 'light', 'system']);

const AppConfigShape = {
  providers: z.array(ProviderConfigSchema),
  activeProviderId: z.string().min(1),
  outputDirMode: OutputDirModeSchema,
  outputSubfolder: z.string().min(1),
  customOutputDir: z.string(),
  conflictPolicy: ConflictPolicySchema,
  concurrency: z.number().int().min(1).max(4),
  executionMode: ExecutionModeSchema,
  autoRepair: z.boolean(),
  maxRepairAttempts: z.number().int().min(0).max(5),
  useHardwareAccel: z.boolean(),
  theme: ThemeModeSchema,
  ffmpegPath: z.string(),
  ffprobePath: z.string(),
} as const;

export const AppConfigSchema = z.object(AppConfigShape);

/**
 * Partial update accepted by `settings:update`. Every field is optional so the
 * renderer can patch a single setting without resending the whole config.
 * Unknown keys are rejected so malformed payloads surface as structured errors.
 */
export const AppConfigPatchSchema = z
  .object({
    providers: z.array(ProviderConfigSchema).optional(),
    activeProviderId: z.string().min(1).optional(),
    outputDirMode: OutputDirModeSchema.optional(),
    outputSubfolder: z.string().min(1).optional(),
    customOutputDir: z.string().optional(),
    conflictPolicy: ConflictPolicySchema.optional(),
    concurrency: z.number().int().min(1).max(4).optional(),
    executionMode: ExecutionModeSchema.optional(),
    autoRepair: z.boolean().optional(),
    maxRepairAttempts: z.number().int().min(0).max(5).optional(),
    useHardwareAccel: z.boolean().optional(),
    theme: ThemeModeSchema.optional(),
    ffmpegPath: z.string().optional(),
    ffprobePath: z.string().optional(),
  })
  .strict();

/* -------------------------------------------------------------------------- */
/* Input schemas                                                              */
/* -------------------------------------------------------------------------- */

export const EnvDetectInputSchema = z
  .object({ forceRefresh: z.boolean().optional() })
  .strict();

export const EnvDownloadFfmpegInputSchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(1)
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      }, 'Must be a valid http(s) URL')
      .optional(),
    expectedSha256: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{64}$/, 'Expected SHA-256 must be 64 hex characters')
      .optional(),
  })
  .strict();

export const MediaExpandPathsInputSchema = z
  .object({ paths: z.array(z.string().min(1)).min(1) })
  .strict();

export const MediaProbeInputSchema = z
  .object({ paths: z.array(z.string().min(1)).min(1) })
  .strict();

export const PlanGenerateInputSchema = z
  .object({
    files: z.array(MediaProbeSummarySchema).min(1),
    userPrompt: z.string().min(1),
    providerId: z.string().min(1).optional(),
    useHardwareAccel: z.boolean().optional(),
  })
  .strict();

export const PlanRepairInputSchema = z.object({ jobId: z.string().min(1) }).strict();

export const QueueEnqueueInputSchema = z
  .object({
    plan: ExecutionPlanSchema,
    inputPaths: z.array(z.string().min(1)).min(1),
    outputDir: z.string().min(1).optional(),
    conflictPolicy: ConflictPolicySchema.optional(),
    autoRepair: z.boolean().optional(),
    providerId: z.string().min(1).optional(),
  })
  .strict();

export const QueueCancelInputSchema = z.object({ jobId: z.string().min(1).optional() }).strict();
export const QueueRetryInputSchema = z.object({ jobId: z.string().min(1) }).strict();
export const QueueEmptyInputSchema = z.object({}).strict().optional();

export const PresetSaveInputSchema = z.object({ preset: PresetTemplateSchema }).strict();
export const PresetDeleteInputSchema = z.object({ id: z.string().min(1) }).strict();
export const PresetExportInputSchema = z.object({ ids: z.array(z.string().min(1)).optional() }).strict();
export const PresetExportFileInputSchema = PresetExportInputSchema;
export const PresetImportInputSchema = z.object({ json: z.string().min(2) }).strict();
export const PresetRenderInputSchema = z
  .object({
    presetId: z.string().min(1),
    inputPaths: z.array(z.string().min(1)).min(1),
    outputDir: z.string().min(1).optional(),
    paramValues: z.record(z.union([z.string(), z.number()])).optional(),
    conflictPolicy: ConflictPolicySchema.optional(),
  })
  .strict();

export const SettingsSetApiKeyInputSchema = z
  .object({
    providerId: z.string().min(1),
    apiKey: z.string().min(1),
  })
  .strict();
export const SettingsDeleteApiKeyInputSchema = z.object({ providerId: z.string().min(1) }).strict();
export const SettingsTestProviderInputSchema = z.object({ providerId: z.string().min(1) }).strict();
export const SettingsListOllamaModelsInputSchema = z
  .object({ baseUrl: z.string().min(1).optional() })
  .strict();

export const ShellOpenPathInputSchema = z.object({ path: z.string().min(1) }).strict();
export const ShellShowInFolderInputSchema = z.object({ path: z.string().min(1) }).strict();

/* -------------------------------------------------------------------------- */
/* Input validation helper                                                    */
/* -------------------------------------------------------------------------- */

export interface ParsedInput<T> {
  ok: true;
  data: T;
}

export interface FailedInput {
  ok: false;
  code: 'VALIDATION_ERROR';
  message: string;
}

/**
 * Validate an unknown IPC payload against a Zod schema. Returns a structured
 * result so handlers can respond with `ipcErr` instead of throwing.
 */
export function safeParseIpcInput<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  label: string,
): ParsedInput<T> | FailedInput {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: `Invalid ${label} payload: ${detail}`,
    };
  }
  return { ok: true, data: parsed.data };
}

/**
 * Renderer/test helper that validates and returns the parsed value, throwing
 * a descriptive Error on failure.
 */
export function parseIpcInput<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const result = safeParseIpcInput(schema, raw, label);
  if (!result.ok) throw new Error(result.message);
  return result.data;
}
