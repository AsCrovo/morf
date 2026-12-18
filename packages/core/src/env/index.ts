import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface BinaryInfo {
  name: 'ffmpeg' | 'ffprobe';
  path: string;
  version: string;
  source: 'explicit' | 'managed' | 'path';
}

export interface DiscoverBinariesOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  managedBinDir?: string;
}

export interface BinaryDiscoveryResult {
  ffmpeg: BinaryInfo | null;
  ffprobe: BinaryInfo | null;
}

export interface ExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

/**
 * Run an executable without a shell. This is the single execution primitive
 * used across the core: `shell: false` and `windowsHide: true` are always set.
 */
export async function runExecutable(
  executable: string,
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const result = await execFileAsync(executable, args, {
    shell: false,
    windowsHide: true,
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    encoding: 'utf8',
  });
  return {
    stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? ''),
    stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? ''),
  };
}

export function parseVersionString(output: string): string | null {
  const match = output.match(/(?:ffmpeg|ffprobe)\s+version\s+([^\s]+)/i) ?? output.match(/version\s+([^\s]+)/i);
  return match?.[1] ?? null;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function verifyBinary(name: 'ffmpeg' | 'ffprobe', candidate: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await runExecutable(candidate, ['-version'], { timeoutMs: 8_000 });
    const combined = `${stdout}\n${stderr}`;
    return parseVersionString(combined);
  } catch {
    return null;
  }
}

async function findOnPath(name: 'ffmpeg' | 'ffprobe'): Promise<string | null> {
  const binaryName = name;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await runExecutable('where.exe', [binaryName], { timeoutMs: 5_000 });
      const first = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      return first ?? null;
    }
    const { stdout } = await runExecutable('which', [binaryName], { timeoutMs: 5_000 });
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return first ?? null;
  } catch {
    return null;
  }
}

async function resolveOne(
  name: 'ffmpeg' | 'ffprobe',
  explicitPath: string | undefined,
  managedBinDir: string | undefined,
): Promise<BinaryInfo | null> {
  if (explicitPath) {
    const version = await verifyBinary(name, explicitPath);
    if (version) {
      return { name, path: path.resolve(explicitPath), version, source: 'explicit' };
    }
    // An explicit path that does not work is a user configuration error:
    // fall through to managed / PATH resolution rather than silently lying.
  }

  if (managedBinDir) {
    const candidates =
      process.platform === 'win32'
        ? [path.join(managedBinDir, `${name}.exe`), path.join(managedBinDir, name)]
        : [path.join(managedBinDir, name), path.join(managedBinDir, `${name}.exe`)];
    for (const candidate of candidates) {
      if (!(await isExecutableFile(candidate))) continue;
      const version = await verifyBinary(name, candidate);
      if (version) {
        return { name, path: path.resolve(candidate), version, source: 'managed' };
      }
    }
  }

  const fromPath = await findOnPath(name);
  if (fromPath) {
    const version = await verifyBinary(name, fromPath);
    if (version) {
      return { name, path: fromPath, version, source: 'path' };
    }
  }

  // Last resort: try direct execution by bare name (relies on OS PATH lookup).
  const directVersion = await verifyBinary(name, name);
  if (directVersion) {
    return { name, path: name, version: directVersion, source: 'path' };
  }

  return null;
}

/**
 * Discover ffmpeg and ffprobe in priority order:
 * 1. explicit user path
 * 2. managed bin directory
 * 3. system PATH
 */
export async function discoverBinaries(options: DiscoverBinariesOptions = {}): Promise<BinaryDiscoveryResult> {
  const [ffmpeg, ffprobe] = await Promise.all([
    resolveOne('ffmpeg', options.ffmpegPath, options.managedBinDir),
    resolveOne('ffprobe', options.ffprobePath, options.managedBinDir),
  ]);
  return { ffmpeg, ffprobe };
}
