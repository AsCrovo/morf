import type { JobSpec, MediaProbeSummary, OutputNamingMode } from '../../../shared/channels';
import { DEFAULT_OUTPUT_CUSTOM_SUFFIX } from '../../../shared/channels';

/** Characters illegal in Windows filenames plus path separators. */
const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|]/g;

/**
 * Mirror of `morf_core::naming::sanitize_suffix`: replace Windows-illegal
 * characters with `_`, strip control characters, trim trailing dots/spaces.
 * Falls back to `_morf` when nothing usable remains.
 */
export function sanitizeOutputSuffix(raw: string): string {
  const replaced = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(ILLEGAL_NAME_CHARS, '_');
  const trimmed = replaced.trim().replace(/[. ]+$/g, '').trimStart();
  return trimmed.length > 0 ? trimmed : DEFAULT_OUTPUT_CUSTOM_SUFFIX;
}

/** Extract a filename stem (without directory or extension) from a path. */
export function fileStemOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.split('/').pop() ?? normalized;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function targetExtension(job: Pick<JobSpec, 'outputExt' | 'outputFileName'>): string {
  const planned = job.outputExt.trim().replace(/^\./, '');
  if (planned.length > 0) return planned;
  const normalized = job.outputFileName.replace(/\\/g, '/');
  const dot = normalized.lastIndexOf('.');
  return dot > 0 ? normalized.slice(dot + 1) : '';
}

/** Upstream job ids referenced by a job (dependsOn + JOB_/CONCAT_LIST tokens). */
export function effectivePlanDependencies(job: JobSpec): string[] {
  const deps: string[] = [];
  const add = (id: string): void => {
    if (id.length > 0 && !deps.includes(id)) deps.push(id);
  };
  for (const dep of job.dependsOn ?? []) add(dep);
  for (const arg of job.argv) {
    const jobTokens = arg.matchAll(/\{\{JOB_([A-Za-z0-9_-]+)_OUTPUT\}\}/g);
    for (const match of jobTokens) {
      const id = match[1];
      if (id) add(id);
    }
    const concatTokens = arg.matchAll(/\{\{CONCAT_LIST:([^}]+)\}\}/g);
    for (const match of concatTokens) {
      const entries = (match[1] ?? '').split(',').map((entry) => entry.trim());
      for (const entry of entries) {
        if (entry.length > 0 && !/^INPUT_\d+$/.test(entry)) add(entry);
      }
    }
  }
  return deps;
}

/** Direct original input indices referenced by a job (inputIndices + INPUT_n placeholders). */
export function directJobInputIndices(job: JobSpec): number[] {
  const indices: number[] = [];
  const add = (index: number): void => {
    if (!indices.includes(index)) indices.push(index);
  };
  for (const index of job.inputIndices) add(index);
  for (const arg of job.argv) {
    for (const match of arg.matchAll(/\{\{INPUT_(\d+)\}\}/g)) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed >= 0) add(parsed);
    }
    for (const match of arg.matchAll(/\{\{CONCAT_LIST:([^}]+)\}\}/g)) {
      for (const entry of (match[1] ?? '').split(',').map((value) => value.trim())) {
        const found = /^INPUT_(\d+)$/.exec(entry);
        if (found) add(Number(found[1]));
      }
    }
  }
  return indices;
}

/**
 * Compute each job's transitive root original input indices across a plan
 * (mirrors Rust `naming::plan_source_indices`). Used for chained plans such as
 * remove-range + concat whose final job has no direct `inputIndices`.
 */
export function planJobSourceIndices(jobs: JobSpec[]): Record<string, number[]> {
  const resolved: Record<string, number[]> = {};
  for (const job of jobs) {
    const indices = directJobInputIndices(job);
    for (const dep of effectivePlanDependencies(job)) {
      for (const index of resolved[dep] ?? []) {
        if (!indices.includes(index)) indices.push(index);
      }
    }
    resolved[job.id] = indices;
  }
  return resolved;
}

/**
 * Renderer-side preview of the resolved output filename for a single job,
 * mirroring the Rust naming rules (intermediate jobs are never renamed;
 * multi-file merge jobs keep their planned name under `keep-original` and get
 * the suffix appended under `custom-suffix`).
 */
export function previewOutputFileName(
  job: Pick<JobSpec, 'outputFileName' | 'outputExt' | 'intermediate' | 'inputIndices' | 'dependsOn'>,
  files: MediaProbeSummary[],
  mode: OutputNamingMode,
  suffix: string,
  sourceIndices?: number[],
): string {
  if (job.intermediate) return job.outputFileName;
  if (mode === 'preset-default') return job.outputFileName;

  const indices = sourceIndices ?? job.inputIndices;
  const subFiles = indices
    .map((index) => files[index])
    .filter((file): file is MediaProbeSummary => Boolean(file && file.path));
  const distinctPaths = new Set(subFiles.map((file) => file.path.toLowerCase()));
  const singleSource = distinctPaths.size === 1;
  const sourceFile = singleSource ? subFiles[0] : undefined;

  if (mode === 'keep-original') {
    if (!singleSource || !sourceFile) return job.outputFileName;
    const ext = targetExtension(job);
    return ext.length > 0 ? `${fileStemOf(sourceFile.path)}.${ext}` : fileStemOf(sourceFile.path);
  }

  const cleaned = sanitizeOutputSuffix(suffix);
  if (singleSource && sourceFile) {
    const ext = targetExtension(job);
    const stem = fileStemOf(sourceFile.path);
    return ext.length > 0 ? `${stem}${cleaned}.${ext}` : `${stem}${cleaned}`;
  }

  const normalized = job.outputFileName.replace(/\\/g, '/');
  const base = normalized.split('/').pop() ?? normalized;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot + 1) : '';
  if (stem.toLowerCase().endsWith(cleaned.toLowerCase())) {
    return ext.length > 0 ? `${stem}.${ext}` : stem;
  }
  return ext.length > 0 ? `${stem}${cleaned}.${ext}` : `${stem}${cleaned}`;
}

/** Human-readable labels for the output naming mode segmented control. */
export const OUTPUT_NAMING_LABEL: Record<OutputNamingMode, string> = {
  'preset-default': '按方案/预设默认',
  'keep-original': '保留原文件名',
  'custom-suffix': '添加统一后缀',
};

export const OUTPUT_NAMING_OPTIONS: OutputNamingMode[] = [
  'preset-default',
  'keep-original',
  'custom-suffix',
];
