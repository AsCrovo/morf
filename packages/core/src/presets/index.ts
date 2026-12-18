import path from 'node:path';

import { validateAndResolveJob } from '../guard/index.js';
import type { GuardedJob } from '../guard/index.js';
import type {
  ConflictPolicy,
  JobSpec,
  PresetTemplate,
} from '../schema/index.js';
import {
  PresetTemplateSchema,
} from '../schema/index.js';

const PARAM_PLACEHOLDER_REGEX = /\{\{([A-Za-z0-9_]+)\}\}/g;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stemOf(filePath: string): string {
  const base = path.basename(filePath);
  const ext = path.extname(base);
  return ext.length > 0 ? base.slice(0, -ext.length) : base;
}

function renderArgWithParams(
  arg: string,
  params: Record<string, string | number>,
  missing: Set<string>,
): string {
  return arg.replace(PARAM_PLACEHOLDER_REGEX, (full, key: string) => {
    if (key === 'OUTPUT' || /^INPUT_\d+$/.test(key)) return full;
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return String(params[key]);
    }
    missing.add(key);
    return full;
  });
}

export interface RenderPresetOptions {
  paramValues?: Record<string, string | number>;
}

/**
 * Render a PresetTemplate into concrete JobSpec objects (one per job) with
 * placeholder substitution and parameter-slot resolution. Call `validateAndResolveJob`
 * on each result to apply guard/path rules and obtain resolved argv.
 */
export function renderPreset(
  preset: PresetTemplate,
  inputPaths: string[],
  outputDir: string,
  paramValues: Record<string, string | number> = {},
): JobSpec[] {
  const parsed = PresetTemplateSchema.parse(preset);
  if (inputPaths.length === 0) {
    throw new Error(`Preset "${parsed.id}" requires at least one input file.`);
  }

  const params: Record<string, string | number> = {};
  for (const parameter of parsed.parameters) {
    params[parameter.key] =
      Object.prototype.hasOwnProperty.call(paramValues, parameter.key)
        ? (paramValues[parameter.key] as string | number)
        : parameter.defaultValue;
  }
  for (const [key, value] of Object.entries(paramValues)) {
    params[key] = value;
  }

  const missing = new Set<string>();
  const baseArgv = parsed.argvTemplate.map((arg) => renderArgWithParams(arg, params, missing));
  const renderedExt = renderArgWithParams(parsed.outputExt, params, missing).replace(/^\./, '');
  const renderedSuffix = renderArgWithParams(parsed.outputSuffix ?? '', params, missing);
  if (missing.size > 0) {
    throw new Error(
      `Preset "${parsed.id}" is missing values for parameter(s): ${[...missing].sort().join(', ')}.`,
    );
  }

  const suffix = renderedSuffix;
  const ext = renderedExt;
  const jobs: JobSpec[] = [];

  if (parsed.mode === 'per_file') {
    inputPaths.forEach((inputPath, index) => {
      const stem = stemOf(inputPath);
      const job: JobSpec = {
        id: `${parsed.id}-${index}`,
        title: `${parsed.name}: ${path.basename(inputPath)}`,
        inputIndices: [index],
        outputFileName: `${stem}${suffix}.${ext}`,
        outputExt: ext,
        argv: baseArgv.map((arg) =>
          arg.replace(/\{\{INPUT_0\}\}/g, `{{INPUT_${index}}}`),
        ),
        riskLevel: classifyRisk(baseArgv),
        explanation: parsed.description,
      };
      jobs.push(job);
    });
    return jobs;
  }

  // merge_all: a single job consuming all inputs.
  const firstStem = stemOf(inputPaths[0] ?? 'output');
  const merged: JobSpec = {
    id: `${parsed.id}-merged`,
    title: `${parsed.name}: ${inputPaths.length} file(s)`,
    inputIndices: inputPaths.map((_path, index) => index),
    outputFileName: `${firstStem}_merged${suffix}.${ext}`,
    outputExt: ext,
    argv: baseArgv,
    riskLevel: classifyRisk(baseArgv),
    explanation: parsed.description,
  };
  return [merged];
}

function classifyRisk(argv: string[]): 'safe' | 'reencode' | 'destructive' {
  const destructive = argv.some((arg) => arg === '-an' || arg === '-vn' || arg === '-sn');
  if (destructive) return 'destructive';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '-c' || arg === '-codec') {
      const value = argv[i + 1];
      if (value !== undefined && value !== 'copy') return 'reencode';
      continue;
    }
    if (/^-c(:[vas])?$/.test(arg) && arg !== '-c') {
      const value = argv[i + 1];
      if (value !== undefined && value !== 'copy') return 'reencode';
    }
  }
  return 'safe';
}

/** Convenience: render + validate/resolve through the guard in one step. */
export async function renderAndGuardPreset(
  preset: PresetTemplate,
  inputPaths: string[],
  outputDir: string,
  paramValues: Record<string, string | number> = {},
  conflictPolicy?: ConflictPolicy,
): Promise<GuardedJob[]> {
  const jobs = renderPreset(preset, inputPaths, outputDir, paramValues);
  const options: { conflictPolicy?: ConflictPolicy } = {};
  if (conflictPolicy !== undefined) options.conflictPolicy = conflictPolicy;
  return Promise.all(jobs.map((job) => validateAndResolveJob(job, inputPaths, outputDir, options)));
}

export function exportPresetsJson(presets: PresetTemplate[]): string {
  const validated = presets.map((preset) => PresetTemplateSchema.parse(preset));
  return `${JSON.stringify({ version: 'morf-preset-v1', presets: validated }, null, 2)}\n`;
}

export function importPresetsJson(jsonText: string): PresetTemplate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    throw new Error(`Invalid presets JSON: ${errorText(error)}`);
  }
  const root = parsed as { presets?: unknown; version?: unknown } | unknown[];
  const list = Array.isArray(root)
    ? root
    : root !== null && typeof root === 'object' && Array.isArray((root as { presets?: unknown }).presets)
      ? (root as { presets: unknown[] }).presets
      : null;
  if (list === null) {
    throw new Error('Presets JSON must be an array or an object with a "presets" array.');
  }
  return list.map((item, index) => {
    const result = PresetTemplateSchema.safeParse(item);
    if (!result.success) {
      throw new Error(
        `Invalid preset at index ${index} (${(item as { id?: string } | null)?.id ?? 'unknown'}): ${result.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    return result.data;
  });
}

export { BUILTIN_PRESETS } from './builtins.js';
