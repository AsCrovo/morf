import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

export const MAX_SCAN_DEPTH = 5;

export const SUPPORTED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  // video
  '.mp4',
  '.mkv',
  '.mov',
  '.avi',
  '.webm',
  '.flv',
  '.ts',
  '.m4v',
  // audio
  '.mp3',
  '.wav',
  '.flac',
  '.aac',
  '.m4a',
  '.ogg',
  '.opus',
  // image
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.avif',
  '.gif',
  '.bmp',
  '.tiff',
]);

export function isSupportedMediaFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_MEDIA_EXTENSIONS.has(ext);
}

/** Normalize for dedupe: absolute path, case-insensitive comparison on Windows. */
function dedupeKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface ExpandMediaPathsOptions {
  maxDepth?: number;
}

export interface ExpandMediaPathsResult {
  filePaths: string[];
  /** Paths in the input list that do not exist (kept for diagnostics). */
  missingPaths: string[];
}

async function walkDirectory(
  dir: string,
  depth: number,
  maxDepth: number,
  seen: Set<string>,
  out: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  // Deterministic ordering regardless of filesystem enumeration order.
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const info = await stat(fullPath);
        isDirectory = info.isDirectory();
        isFile = info.isFile();
      } catch {
        continue;
      }
    }
    if (isDirectory) {
      if (depth < maxDepth) {
        await walkDirectory(fullPath, depth + 1, maxDepth, seen, out);
      }
      continue;
    }
    if (!isFile) continue;
    if (!isSupportedMediaFile(fullPath)) continue;
    const key = dedupeKey(fullPath);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path.resolve(fullPath));
  }
}

/**
 * Expand a mixed list of file and folder paths into a deduplicated list of
 * supported media files. Folders are walked recursively up to `maxDepth`.
 */
export async function expandMediaPaths(
  inputPaths: string[],
  options: ExpandMediaPathsOptions = {},
): Promise<ExpandMediaPathsResult> {
  const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? MAX_SCAN_DEPTH));
  const seen = new Set<string>();
  const out: string[] = [];
  const missingPaths: string[] = [];

  for (const rawPath of inputPaths) {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) continue;
    const resolved = path.resolve(rawPath);
    let info;
    try {
      info = await stat(resolved);
    } catch {
      missingPaths.push(rawPath);
      continue;
    }
    if (info.isDirectory()) {
      await walkDirectory(resolved, 0, maxDepth, seen, out);
      continue;
    }
    if (!info.isFile()) continue;
    // Explicitly passed files are filtered by the same media whitelist.
    if (!isSupportedMediaFile(resolved)) continue;
    const key = dedupeKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }

  return { filePaths: out, missingPaths };
}
