import AdmZip from 'adm-zip';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { discoverBinaries, type BinaryDiscoveryResult } from './index.js';

/** Official FFmpeg release essentials archive for Windows x64. */
export const DEFAULT_FFMPEG_DOWNLOAD_URL =
  'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';

export type FfmpegDownloadStage = 'downloading' | 'verifying' | 'extracting' | 'done' | 'error';

export interface FfmpegDownloadProgress {
  stage: FfmpegDownloadStage;
  /** 0–100 when a total size is known, otherwise `null`. */
  percent: number | null;
  receivedBytes: number;
  totalBytes: number | null;
  message: string;
}

export interface DownloadFfmpegOptions {
  /** Destination folder for the managed `ffmpeg` / `ffprobe` binaries. */
  targetDir: string;
  /** Archive download URL (defaults to the Windows x64 essentials build). */
  url?: string;
  /** Optional hex SHA-256 of the archive; verified before extracting. */
  expectedSha256?: string;
  /** Optional cancellation signal. Temp files are always cleaned up. */
  signal?: AbortSignal;
  /** Optional progress callback covering download, verify, extract, and done. */
  onProgress?: (event: FfmpegDownloadProgress) => void;
  /** Test seam for deterministic `fetch` injection. */
  fetchImpl?: typeof fetch;
  /** Test seam replacing the final `-version` binary verification. */
  verifyBinaries?: (targetDir: string) => Promise<BinaryDiscoveryResult>;
}

export class FfmpegDownloadError extends Error {
  readonly stage: FfmpegDownloadStage;

  constructor(stage: FfmpegDownloadStage, message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'FfmpegDownloadError';
    this.stage = stage;
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('FFmpeg download was canceled.');
  error.name = 'AbortError';
  return error;
}

function ensureNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function binaryNames(): { ffmpeg: string; ffprobe: string } {
  return process.platform === 'win32'
    ? { ffmpeg: 'ffmpeg.exe', ffprobe: 'ffprobe.exe' }
    : { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
}

/**
 * Normalize an archive entry path and reject anything that could escape the
 * extraction root: absolute paths, drive letters, null bytes, or `..` segments.
 */
export function normalizeZipEntryPath(entryName: string): string {
  if (entryName.includes('\0')) {
    throw new FfmpegDownloadError('extracting', 'Archive contains an entry with a null byte.');
  }
  const unified = entryName.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified) || path.posix.isAbsolute(unified)) {
    throw new FfmpegDownloadError(
      'extracting',
      `Archive entry uses an absolute path and was rejected: ${entryName}`,
    );
  }
  const segments = unified
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw new FfmpegDownloadError(
      'extracting',
      `Archive entry contains a path traversal segment and was rejected: ${entryName}`,
    );
  }
  return segments.join('/');
}

function findBinaryEntry(entries: AdmZip.IZipEntry[], wanted: string): AdmZip.IZipEntry | null {
  const lowerWanted = wanted.toLowerCase();
  const matches = entries.filter((entry) => {
    if (entry.isDirectory) return false;
    const normalized = normalizeZipEntryPath(entry.entryName);
    return path.posix.basename(normalized).toLowerCase() === lowerWanted;
  });
  // Prefer the shallowest match (e.g. `ffmpeg-7.1-essentials_build/bin/ffmpeg.exe`).
  matches.sort((a, b) => {
    const depthA = normalizeZipEntryPath(a.entryName).split('/').length;
    const depthB = normalizeZipEntryPath(b.entryName).split('/').length;
    return depthA - depthB;
  });
  return matches[0] ?? null;
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(
    createReadStream(filePath),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback();
      },
    }),
  );
  return hash.digest('hex');
}

/**
 * Download an FFmpeg archive, optionally verify its SHA-256 checksum, safely
 * extract `ffmpeg` + `ffprobe` (zip-slip protected), and atomically install
 * them into the managed bin directory. Temporary files are always removed.
 */
export async function downloadFfmpegBinaries(
  options: DownloadFfmpegOptions,
): Promise<BinaryDiscoveryResult> {
  const { targetDir, signal, onProgress } = options;
  const downloadUrl =
    options.url && options.url.trim().length > 0 ? options.url.trim() : DEFAULT_FFMPEG_DOWNLOAD_URL;
  const expectedSha256 = options.expectedSha256?.trim().toLowerCase() || undefined;
  const fetchImpl = options.fetchImpl ?? fetch;
  const verifyBinaries = options.verifyBinaries ?? discoverBinaries;
  const names = binaryNames();
  const isWindows = process.platform === 'win32';

  const emit = (event: FfmpegDownloadProgress): void => {
    try {
      onProgress?.(event);
    } catch {
      // Progress listeners must never break the download lifecycle.
    }
  };

  if (signal?.aborted) {
    const error = abortError(signal);
    emit({ stage: 'error', percent: null, receivedBytes: 0, totalBytes: null, message: error.message });
    throw error;
  }

  const stagingRoot = await mkdtemp(path.join(os.tmpdir(), 'morf-ffmpeg-'));
  const archivePath = path.join(stagingRoot, 'ffmpeg-archive.zip');
  const extractDir = path.join(stagingRoot, 'extract');
  let installedAny = false;

  try {
    emit({
      stage: 'downloading',
      percent: 0,
      receivedBytes: 0,
      totalBytes: null,
      message: '正在连接下载源…',
    });

    const response = await fetchImpl(downloadUrl, {
      method: 'GET',
      redirect: 'follow',
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!response.ok) {
      throw new FfmpegDownloadError(
        'downloading',
        `下载失败：服务器返回 HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
      );
    }
    if (!response.body) {
      throw new FfmpegDownloadError('downloading', '下载失败：响应为空，无法读取文件流。');
    }

    const contentLength = response.headers.get('content-length');
    const parsedTotal = contentLength ? Number(contentLength) : Number.NaN;
    const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;

    let receivedBytes = 0;
    let lastPercent = -1;
    const progressStream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        const percent =
          totalBytes !== null ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : null;
        if (percent === null || percent !== lastPercent) {
          lastPercent = percent ?? lastPercent;
          emit({
            stage: 'downloading',
            percent,
            receivedBytes,
            totalBytes,
            message:
              percent !== null
                ? `正在下载 FFmpeg（${percent}%）…`
                : `正在下载 FFmpeg（${(receivedBytes / 1024 / 1024).toFixed(1)} MB）…`,
          });
        }
        callback(null, chunk);
      },
    });

    const sourceStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    try {
      await pipeline(sourceStream, progressStream, createWriteStream(archivePath), { signal });
    } catch (error) {
      if (signal?.aborted || (error as { name?: string }).name === 'AbortError') {
        throw abortError(signal);
      }
      throw new FfmpegDownloadError('downloading', `下载流中断：${(error as Error).message}`, {
        cause: error,
      });
    }

    ensureNotAborted(signal);
    emit({
      stage: 'downloading',
      percent: totalBytes !== null ? 100 : null,
      receivedBytes,
      totalBytes,
      message: '下载完成，准备校验…',
    });

    if (expectedSha256 !== undefined) {
      emit({
        stage: 'verifying',
        percent: null,
        receivedBytes,
        totalBytes,
        message: '正在校验 SHA-256…',
      });
      ensureNotAborted(signal);
      const actual = (await sha256OfFile(archivePath)).toLowerCase();
      if (actual !== expectedSha256) {
        throw new FfmpegDownloadError(
          'verifying',
          `SHA-256 校验失败：期望 ${expectedSha256}，实际 ${actual}。已删除临时文件。`,
        );
      }
      emit({
        stage: 'verifying',
        percent: 100,
        receivedBytes,
        totalBytes,
        message: 'SHA-256 校验通过。',
      });
    }

    ensureNotAborted(signal);
    emit({
      stage: 'extracting',
      percent: 0,
      receivedBytes,
      totalBytes,
      message: '正在解压 ffmpeg 与 ffprobe…',
    });

    // Inspect every entry name before writing anything so zip-slip entries are
    // rejected deterministically without ever touching the filesystem.
    let entries: AdmZip.IZipEntry[];
    try {
      const zip = new AdmZip(await readFile(archivePath));
      entries = zip.getEntries();
    } catch (error) {
      throw new FfmpegDownloadError(
        'extracting',
        `无法解析 ZIP 归档：${(error as Error).message}`,
        { cause: error },
      );
    }
    for (const entry of entries) {
      normalizeZipEntryPath(entry.entryName);
    }

    const ffmpegEntry = findBinaryEntry(entries, names.ffmpeg);
    const ffprobeEntry = findBinaryEntry(entries, names.ffprobe);
    if (!ffmpegEntry || !ffprobeEntry) {
      const missing = [!ffmpegEntry ? names.ffmpeg : null, !ffprobeEntry ? names.ffprobe : null]
        .filter((value): value is string => value !== null)
        .join(', ');
      throw new FfmpegDownloadError('extracting', `归档中缺少必要文件：${missing}。`);
    }

    await mkdir(extractDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });

    const staged: Array<{ stagedPath: string; destination: string }> = [];
    for (const [entry, name] of [
      [ffmpegEntry, names.ffmpeg],
      [ffprobeEntry, names.ffprobe],
    ] as const) {
      const stagedPath = path.join(extractDir, name);
      await writeFile(stagedPath, entry.getData());
      if (!isWindows) await chmod(stagedPath, 0o755);
      staged.push({ stagedPath, destination: path.join(targetDir, name) });
    }

    // Atomic install: stage in tmp, then rename/copy into the managed bin dir.
    for (const { stagedPath, destination } of staged) {
      try {
        await rename(stagedPath, destination);
      } catch {
        const tempDest = `${destination}.morf-tmp`;
        await copyFile(stagedPath, tempDest);
        await rename(tempDest, destination);
      }
      if (!isWindows) await chmod(destination, 0o755);
      installedAny = true;
    }

    emit({
      stage: 'extracting',
      percent: 100,
      receivedBytes,
      totalBytes,
      message: '解压完成，正在验证可执行文件…',
    });

    const binaries = await verifyBinaries(targetDir);
    if (!binaries.ffmpeg || !binaries.ffprobe) {
      const missing = [
        !binaries.ffmpeg ? names.ffmpeg : null,
        !binaries.ffprobe ? names.ffprobe : null,
      ]
        .filter((value): value is string => value !== null)
        .join(', ');
      throw new FfmpegDownloadError(
        'extracting',
        `解压后的可执行文件无法运行（${missing}），请检查下载包或系统环境。`,
      );
    }

    emit({
      stage: 'done',
      percent: 100,
      receivedBytes,
      totalBytes,
      message: '托管版 FFmpeg 已就绪。',
    });
    return binaries;
  } catch (error) {
    if (installedAny) {
      // Never leave unverified binaries behind in the managed directory.
      for (const name of [names.ffmpeg, names.ffprobe]) {
        try {
          await rm(path.join(targetDir, name), { force: true });
        } catch {
          // Best-effort rollback.
        }
      }
    }
    const abortWasRequested =
      signal?.aborted ||
      (error as { name?: string }).name === 'AbortError' ||
      (error as { name?: string }).name === 'TimeoutError';
    const finalError = abortWasRequested ? abortError(signal) : error;
    emit({
      stage: 'error',
      percent: null,
      receivedBytes: 0,
      totalBytes: null,
      message: finalError instanceof Error ? finalError.message : String(finalError),
    });
    throw finalError;
  } finally {
    try {
      await rm(stagingRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the temp archive and staging directory.
    }
  }
}
