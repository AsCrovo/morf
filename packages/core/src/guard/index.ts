import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { ConflictPolicy, JobSpec } from '../schema/index.js';

export class GuardError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
  }
}

export interface GuardOptions {
  conflictPolicy?: ConflictPolicy;
  allowNetworkProtocols?: boolean;
}

export interface GuardedJob {
  job: JobSpec;
  inputPaths: string[];
  outputPath: string;
  resolvedArgv: string[];
  skipped: boolean;
  conflictPolicy: ConflictPolicy;
}

export const INPUT_PLACEHOLDER_REGEX = /\{\{INPUT_(\d+)\}\}/g;
export const OUTPUT_PLACEHOLDER = '{{OUTPUT}}';

/** Executables that must never be accepted as argv[0]. */
const BLOCKED_EXECUTABLES = new Set([
  'ffmpeg',
  'ffmpeg.exe',
  'ffprobe',
  'ffprobe.exe',
  'ffplay',
  'ffplay.exe',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'wscript',
  'wscript.exe',
  'cscript',
  'cscript.exe',
  'python',
  'python.exe',
  'node',
  'node.exe',
]);

const BLOCKED_PROTOCOLS = [
  'http://',
  'https://',
  'rtsp://',
  'rtmp://',
  'tcp://',
  'udp://',
  'sftp://',
  'ftp://',
  'srt://',
  'concat:',
  'subfile:',
];

/**
 * Options whose values are FFmpeg filter graphs or filter expressions. These
 * legitimately contain `;`, `,`, `[`, `]` etc., and are still passed with
 * `shell: false`, so semicolons inside them are not shell chaining.
 */
const FILTER_VALUE_OPTIONS = new Set([
  '-vf',
  '-af',
  '-filter_complex',
  '-lavfi',
  '-filter',
]);

/** Tokens that are unambiguously shell command chaining, even inside a single argument. */
const HARD_CHAIN_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /&&/, label: '&&' },
  { pattern: /\|\|/, label: '||' },
  { pattern: /`/, label: 'backtick' },
  { pattern: /\$\(/, label: '$(' },
  { pattern: /\r|\n/, label: 'newline' },
];

/** Standalone shell separators rejected wherever they appear as a full argument. */
const STANDALONE_BLOCKED_ARGS = new Set([';', '|', '>', '>>', '<', '&', '&&', '||', '$(', '`']);

function isShellLikeExecutable(value: string): boolean {
  const base = path.basename(value).toLowerCase();
  if (BLOCKED_EXECUTABLES.has(base)) return true;
  return /\.(exe|bat|cmd|com|ps1|sh)$/i.test(base);
}

function canonicalForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate argument structure and placeholder references for a JobSpec without
 * doing I/O. Throws `GuardError` on any violation.
 */
export function validateJobSpec(job: JobSpec, inputPaths: string[], options: GuardOptions = {}): void {
  if (!Array.isArray(job.argv) || job.argv.length === 0) {
    throw new GuardError('EMPTY_ARGV', 'Job argv must be a non-empty array.');
  }
  for (const arg of job.argv) {
    if (typeof arg !== 'string') {
      throw new GuardError('INVALID_ARG', 'Job argv must contain only strings.');
    }
  }

  const [first] = job.argv;
  if (first !== undefined) {
    if (first.length === 0) {
      throw new GuardError('EMPTY_ARGV0', 'argv[0] must not be empty.');
    }
    if (
      !first.startsWith('-') ||
      isShellLikeExecutable(first) ||
      first === 'ffmpeg' ||
      first === 'ffprobe'
    ) {
      throw new GuardError(
        'EXECUTABLE_NOT_ALLOWED',
        `argv[0] must be an FFmpeg option (e.g. "-i"), not an executable or path: "${first}".`,
      );
    }
  }

  // Security scan across all args.
  for (let i = 0; i < job.argv.length; i += 1) {
    const arg = job.argv[i] as string;
    const previous = i > 0 ? job.argv[i - 1] : undefined;
    const lowerArg = arg.toLowerCase();
    const isFilterValue =
      (previous !== undefined && FILTER_VALUE_OPTIONS.has(previous.toLowerCase())) ||
      [...FILTER_VALUE_OPTIONS].some((option) => lowerArg.startsWith(`${option}=`));
    const isOption = arg.startsWith('-');

    if (STANDALONE_BLOCKED_ARGS.has(arg.trim()) && !isFilterValue) {
      throw new GuardError('SHELL_TOKEN', `Argument #${i} is a forbidden shell separator: "${arg}".`);
    }

    for (const { pattern, label } of HARD_CHAIN_PATTERNS) {
      if (label === 'newline' && isFilterValue) continue;
      if (pattern.test(arg)) {
        // Filter graphs with shell chaining tokens remain forbidden too; no
        // valid FFmpeg filter uses &&, ||, backticks or $(.
        throw new GuardError('SHELL_TOKEN', `Argument #${i} contains forbidden shell token "${label}": "${arg}".`);
      }
    }

    // Filter graphs (-vf, -filter_complex, ...) legitimately use `;` to separate
    // chains, so `;` is only rejected outside filter-value arguments. Pipes and
    // redirections are never legitimate in FFmpeg arguments.
    if (!isFilterValue && !isOption) {
      if (arg.includes(';')) {
        throw new GuardError('SHELL_TOKEN', `Argument #${i} contains a shell command separator ";": "${arg}".`);
      }
      if (/[|<>]/.test(arg)) {
        throw new GuardError('SHELL_TOKEN', `Argument #${i} contains a shell pipe/redirection: "${arg}".`);
      }
    }
  }

  // Network / dangerous protocol check (security checks run before placeholder
  // validation so blocked protocols are reported with the right reason).
  if (!options.allowNetworkProtocols) {
    for (const arg of job.argv) {
      const lower = arg.toLowerCase();
      for (const protocol of BLOCKED_PROTOCOLS) {
        if (lower.startsWith(protocol) || lower.includes(`=${protocol}`) || lower.includes(`:${protocol}`) || lower.includes(`'${protocol}`) || lower.includes(`"${protocol}`)) {
          throw new GuardError(
            'BLOCKED_PROTOCOL',
            `Network or concat protocol "${protocol}" is not allowed unless explicitly enabled: "${arg}".`,
          );
        }
        // input-style `-i http://...` is handled above; also catch `proto://` anywhere.
        if (protocol.endsWith('://') && lower.includes(protocol)) {
          throw new GuardError(
            'BLOCKED_PROTOCOL',
            `Network protocol "${protocol}" is not allowed unless explicitly enabled: "${arg}".`,
          );
        }
      }
    }
  }

  if (!Array.isArray(job.inputIndices) || job.inputIndices.length === 0) {
    throw new GuardError('NO_INPUTS', 'Job must reference at least one input index.');
  }
  const uniqueIndices = new Set<number>();
  for (const index of job.inputIndices) {
    if (!Number.isInteger(index) || index < 0 || index >= inputPaths.length) {
      throw new GuardError(
        'INPUT_INDEX_OUT_OF_BOUNDS',
        `Input index ${index} is out of bounds for ${inputPaths.length} provided file(s).`,
      );
    }
    if (uniqueIndices.has(index)) {
      throw new GuardError('DUPLICATE_INPUT_INDEX', `Input index ${index} is referenced more than once.`);
    }
    uniqueIndices.add(index);
  }

  let inputPlaceholderCount = 0;
  let outputPlaceholderCount = 0;
  for (const arg of job.argv) {
    for (const match of arg.matchAll(INPUT_PLACEHOLDER_REGEX)) {
      const index = Number(match[1]);
      if (!Number.isInteger(index) || index < 0 || index >= inputPaths.length) {
        throw new GuardError(
          'PLACEHOLDER_OUT_OF_BOUNDS',
          `Placeholder ${match[0]} references a non-existent input (${inputPaths.length} file(s) provided).`,
        );
      }
      if (!uniqueIndices.has(index)) {
        throw new GuardError(
          'PLACEHOLDER_NOT_DECLARED',
          `Placeholder ${match[0]} is not declared in job.inputIndices.`,
        );
      }
      inputPlaceholderCount += 1;
    }
    const outputs = arg.split(OUTPUT_PLACEHOLDER).length - 1;
    if (arg.includes('{{OUTPUT') && !arg.includes(OUTPUT_PLACEHOLDER)) {
      throw new GuardError('BAD_OUTPUT_PLACEHOLDER', `Malformed output placeholder in argument: "${arg}".`);
    }
    outputPlaceholderCount += outputs;
  }

  if (inputPlaceholderCount === 0) {
    throw new GuardError('NO_INPUT_PLACEHOLDER', 'Job argv must contain at least one {{INPUT_n}} placeholder.');
  }
  if (outputPlaceholderCount !== 1) {
    throw new GuardError(
      'OUTPUT_PLACEHOLDER_COUNT',
      `Job argv must contain exactly one {{OUTPUT}} placeholder (found ${outputPlaceholderCount}).`,
    );
  }

  // Placeholder checks for unknown placeholder syntax: any {{...}} that isn't
  // INPUT_n / OUTPUT is rejected so presets are fully resolved before execution.
  for (const arg of job.argv) {
    for (const match of arg.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) {
      const token = match[1] ?? '';
      if (token === 'OUTPUT') continue;
      if (/^INPUT_\d+$/.test(token)) continue;
      throw new GuardError('UNRESOLVED_PLACEHOLDER', `Unresolved placeholder ${match[0]} in job argv.`);
    }
  }

  if (job.outputFileName.trim().length === 0) {
    throw new GuardError('EMPTY_OUTPUT_NAME', 'outputFileName must not be empty.');
  }
}

/**
 * Resolve the output path and confirm it is strictly contained inside outputDir.
 */
export function resolveSafeOutputPath(outputDir: string, outputFileName: string): string {
  const normalizedOutputDir = path.resolve(outputDir);
  const candidate = path.resolve(normalizedOutputDir, outputFileName);
  const relative = path.relative(normalizedOutputDir, candidate);
  if (
    relative.length === 0 ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes('..')
  ) {
    throw new GuardError(
      'PATH_TRAVERSAL',
      `outputFileName "${outputFileName}" escapes the output directory "${normalizedOutputDir}".`,
    );
  }
  return candidate;
}

async function pickNonConflictingPath(desiredPath: string): Promise<string> {
  if (!(await pathExists(desiredPath))) return desiredPath;
  const dir = path.dirname(desiredPath);
  const ext = path.extname(desiredPath);
  const base = path.basename(desiredPath, ext);
  for (let i = 1; i < 10_000; i += 1) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new GuardError('CONFLICT_EXHAUSTED', `Could not find a free filename for "${desiredPath}".`);
}

function substitutePlaceholders(
  argv: string[],
  inputPaths: string[],
  outputPath: string,
): string[] {
  return argv.map((arg) => {
    let out = arg.replace(INPUT_PLACEHOLDER_REGEX, (_m, index: string) => {
      const resolved = inputPaths[Number(index)];
      if (resolved === undefined) {
        throw new GuardError('PLACEHOLDER_OUT_OF_BOUNDS', `Input index ${index} is out of bounds.`);
      }
      return resolved;
    });
    out = out.replaceAll(OUTPUT_PLACEHOLDER, outputPath);
    return out;
  });
}

/**
 * Validate a JobSpec and resolve concrete input/output paths, applying conflict
 * policy and ensuring no source input file is ever overwritten.
 */
export async function validateAndResolveJob(
  job: JobSpec,
  inputPaths: string[],
  outputDir: string,
  options: GuardOptions = {},
): Promise<GuardedJob> {
  validateJobSpec(job, inputPaths, options);

  const conflictPolicy: ConflictPolicy = options.conflictPolicy ?? 'rename';
  const resolvedInputs = inputPaths.map((p) => path.resolve(p));
  const resolvedOutputDir = path.resolve(outputDir);
  await mkdir(resolvedOutputDir, { recursive: true });

  const desiredOutput = resolveSafeOutputPath(resolvedOutputDir, job.outputFileName);

  // Never overwrite any input file, regardless of policy.
  const canonicalInputs = new Set(resolvedInputs.map((p) => canonicalForCompare(p)));
  if (canonicalInputs.has(canonicalForCompare(desiredOutput))) {
    throw new GuardError(
      'OUTPUT_OVERWRITES_INPUT',
      `Refusing to write output "${desiredOutput}" because it is one of the input files.`,
    );
  }

  let outputPath = desiredOutput;
  let skipped = false;
  const exists = await pathExists(desiredOutput);

  if (exists && conflictPolicy === 'rename') {
    outputPath = await pickNonConflictingPath(desiredOutput);
    if (canonicalInputs.has(canonicalForCompare(outputPath))) {
      throw new GuardError('OUTPUT_OVERWRITES_INPUT', `Resolved output "${outputPath}" collides with an input file.`);
    }
  } else if (exists && conflictPolicy === 'skip') {
    skipped = true;
  }

  let resolvedArgv = substitutePlaceholders(job.argv, resolvedInputs, outputPath);

  if (conflictPolicy === 'overwrite' && !skipped) {
    // Ensure -y is passed for overwrite policy.
    resolvedArgv = resolvedArgv.filter((a) => a !== '-n');
    if (!resolvedArgv.includes('-y')) {
      resolvedArgv = ['-y', ...resolvedArgv];
    }
  }

  return {
    job,
    inputPaths: resolvedInputs,
    outputPath,
    resolvedArgv,
    skipped,
    conflictPolicy,
  };
}
