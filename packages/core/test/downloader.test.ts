import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';

import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_FFMPEG_DOWNLOAD_URL,
  FfmpegDownloadError,
  downloadFfmpegBinaries,
  normalizeZipEntryPath,
} from '../src/env/downloader.js';
import type { BinaryDiscoveryResult, FfmpegDownloadProgress } from '../src/index.js';

function binaryFilenames(): { ffmpeg: string; ffprobe: string } {
  return process.platform === 'win32'
    ? { ffmpeg: 'ffmpeg.exe', ffprobe: 'ffprobe.exe' }
    : { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
}

function buildArchiveBuffer(options?: {
  extraEntries?: Array<{ name: string; data: Buffer | string }>;
  omitFfprobe?: boolean;
}): Buffer {
  const { ffmpeg, ffprobe } = binaryFilenames();
  const zip = new AdmZip();
  zip.addFile(`ffmpeg-test/bin/${ffmpeg}`, Buffer.from('fake-ffmpeg-binary-payload'));
  if (!options?.omitFfprobe) {
    zip.addFile(`ffmpeg-test/bin/${ffprobe}`, Buffer.from('fake-ffprobe-binary-payload'));
  }
  zip.addFile('ffmpeg-test/README.txt', Buffer.from('readme'));
  for (const entry of options?.extraEntries ?? []) {
    zip.addFile(entry.name, Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data));
  }
  return zip.toBuffer();
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Build a tiny uncompressed (stored) ZIP with exact, un-sanitized entry names.
 * `adm-zip` normalizes `../` when adding entries, so a raw writer is needed to
 * genuinely exercise zip-slip rejection in the downloader.
 */
function buildRawStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const checksum = crc32(entry.data) >>> 0;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, entry.data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + entry.data.length;
  }
  const localBuf = Buffer.concat(localParts);
  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(localBuf.length, 16);
  return Buffer.concat([localBuf, centralBuf, end]);
}

function fakeVerify(available = true) {
  const calls: string[] = [];
  const verify = async (targetDir: string): Promise<BinaryDiscoveryResult> => {
    calls.push(targetDir);
    if (!available) return { ffmpeg: null, ffprobe: null };
    const { ffmpeg, ffprobe } = binaryFilenames();
    return {
      ffmpeg: {
        name: 'ffmpeg',
        path: path.join(targetDir, ffmpeg),
        version: '7.1-test',
        source: 'managed',
      },
      ffprobe: {
        name: 'ffprobe',
        path: path.join(targetDir, ffprobe),
        version: '7.1-test',
        source: 'managed',
      },
    };
  };
  return { verify, calls };
}

describe('normalizeZipEntryPath', () => {
  it('normalizes safe nested entry paths', () => {
    expect(normalizeZipEntryPath('ffmpeg-test/bin/ffmpeg.exe')).toBe('ffmpeg-test/bin/ffmpeg.exe');
    expect(normalizeZipEntryPath('foo\\bar\\ffprobe.exe')).toBe('foo/bar/ffprobe.exe');
    expect(normalizeZipEntryPath('./ffmpeg')).toBe('ffmpeg');
  });

  it('rejects traversal, absolute, drive-letter, and null-byte entries', () => {
    for (const bad of ['../evil.txt', 'a/../../evil.txt', '/etc/passwd', 'C:\\windows\\evil', 'a\0b']) {
      expect(() => normalizeZipEntryPath(bad), bad).toThrow(FfmpegDownloadError);
    }
  });
});

describe('downloadFfmpegBinaries', () => {
  let tempRoot: string;
  let targetDir: string;
  let server: http.Server | null = null;

  const startServer = async (
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<string> => {
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no server address');
    return `http://127.0.0.1:${address.port}`;
  };

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'morf-dl-test-'));
    targetDir = path.join(tempRoot, 'bin');
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('streams a zip from a local server, emits progress, extracts binaries, and verifies', async () => {
    const archive = buildArchiveBuffer();
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/ffmpeg.zip') {
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': String(archive.length),
        });
        // Send in two chunks so streaming progress is observable.
        const mid = Math.floor(archive.length / 2);
        res.write(archive.subarray(0, mid));
        setTimeout(() => {
          res.end(archive.subarray(mid));
        }, 10);
        return;
      }
      res.writeHead(404).end('not found');
    });

    const events: FfmpegDownloadProgress[] = [];
    const { verify, calls } = fakeVerify(true);

    const result = await downloadFfmpegBinaries({
      targetDir,
      url: `${baseUrl}/ffmpeg.zip`,
      expectedSha256: sha256(archive),
      onProgress: (event) => events.push(event),
      verifyBinaries: verify,
    });

    expect(result.ffmpeg?.source).toBe('managed');
    expect(result.ffprobe?.source).toBe('managed');
    expect(calls).toEqual([targetDir]);

    const { ffmpeg, ffprobe } = binaryFilenames();
    expect(readFileSync(path.join(targetDir, ffmpeg), 'utf8')).toBe('fake-ffmpeg-binary-payload');
    expect(readFileSync(path.join(targetDir, ffprobe), 'utf8')).toBe('fake-ffprobe-binary-payload');

    const stages = events.map((event) => event.stage);
    expect(stages).toContain('downloading');
    expect(stages).toContain('verifying');
    expect(stages).toContain('extracting');
    expect(stages[stages.length - 1]).toBe('done');
    expect(events.some((event) => event.stage === 'downloading' && (event.percent ?? 0) >= 0)).toBe(true);
    expect(events.find((event) => event.stage === 'done')?.percent).toBe(100);

    // No archive/temp paths left inside targetDir.
    expect(readdirSync(targetDir).sort()).toEqual([ffmpeg, ffprobe].sort());
  });

  it('succeeds without expectedSha256 and reports null total when content-length is unknown', async () => {
    const archive = buildArchiveBuffer();
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/chunked.zip') {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(archive);
        return;
      }
      res.writeHead(404).end('not found');
    });

    const events: FfmpegDownloadProgress[] = [];
    const { verify } = fakeVerify(true);
    const result = await downloadFfmpegBinaries({
      targetDir,
      url: `${baseUrl}/chunked.zip`,
      onProgress: (event) => events.push(event),
      verifyBinaries: verify,
    });

    expect(result.ffmpeg).not.toBeNull();
    expect(events.some((event) => event.stage === 'downloading' && event.percent === null)).toBe(true);
  });

  it('rejects with a descriptive checksum error and cleans up temp files on SHA256 mismatch', async () => {
    const archive = buildArchiveBuffer();
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/ffmpeg.zip') {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(archive.length) });
        res.end(archive);
        return;
      }
      res.writeHead(404).end('not found');
    });

    const events: FfmpegDownloadProgress[] = [];
    const { verify } = fakeVerify(true);
    const wrongHash = '0'.repeat(64);

    await expect(
      downloadFfmpegBinaries({
        targetDir,
        url: `${baseUrl}/ffmpeg.zip`,
        expectedSha256: wrongHash,
        onProgress: (event) => events.push(event),
        verifyBinaries: verify,
      }),
    ).rejects.toMatchObject({
      name: 'FfmpegDownloadError',
      stage: 'verifying',
      message: expect.stringContaining('SHA-256'),
    });

    // Nothing was extracted into the target directory.
    expect(existsSync(targetDir)).toBe(false);
    // Error stage was reported.
    expect(events[events.length - 1]?.stage).toBe('error');

    // Temp staging directories created for the download were cleaned up.
    const leftovers = readdirSync(os.tmpdir()).filter((name) => name.startsWith('morf-ffmpeg-'));
    expect(leftovers).toEqual([]);
  });

  it('rejects non-2xx HTTP responses cleanly with stage downloading', async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(503, 'Service Unavailable').end('down');
    });
    const { verify } = fakeVerify(true);

    await expect(
      downloadFfmpegBinaries({ targetDir, url: `${baseUrl}/ffmpeg.zip`, verifyBinaries: verify }),
    ).rejects.toMatchObject({
      name: 'FfmpegDownloadError',
      stage: 'downloading',
      message: expect.stringContaining('503'),
    });
  });

  it('supports AbortSignal cancellation and removes temp files', async () => {
    const archive = buildArchiveBuffer();
    let releaseServer: (() => void) | null = null;
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/slow.zip') {
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': String(archive.length),
        });
        // Send the first chunk and keep the response open until released.
        res.write(archive.subarray(0, 16));
        releaseServer = () => {
          try {
            res.end(archive.subarray(16));
          } catch {
            // response may already be destroyed by abort
          }
        };
        return;
      }
      res.writeHead(404).end('not found');
    });

    const controller = new AbortController();
    const events: FfmpegDownloadProgress[] = [];
    const { verify } = fakeVerify(true);

    const pending = downloadFfmpegBinaries({
      targetDir,
      url: `${baseUrl}/slow.zip`,
      signal: controller.signal,
      onProgress: (event) => events.push(event),
      verifyBinaries: verify,
    });

    // Abort after the first progress callback arrives.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && events.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    releaseServer?.();

    expect(existsSync(targetDir)).toBe(false);
    const leftovers = readdirSync(os.tmpdir()).filter((name) => name.startsWith('morf-ffmpeg-'));
    expect(leftovers).toEqual([]);
    expect(events[events.length - 1]?.stage).toBe('error');
  });

  it('rejects zip-slip entries before extracting anything', async () => {
    const { ffmpeg, ffprobe } = binaryFilenames();
    const archive = buildRawStoredZip([
      { name: `ffmpeg-test/bin/${ffmpeg}`, data: Buffer.from('fake-ffmpeg') },
      { name: `ffmpeg-test/bin/${ffprobe}`, data: Buffer.from('fake-ffprobe') },
      { name: '../evil.txt', data: Buffer.from('pwned') },
    ]);
    const zipEntries = new AdmZip(archive).getEntries().map((entry) => entry.entryName);
    expect(zipEntries.some((name) => name.includes('..'))).toBe(true);

    const baseUrl = await startServer((req, res) => {
      if (req.url === '/evil.zip') {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(archive.length) });
        res.end(archive);
        return;
      }
      res.writeHead(404).end('not found');
    });
    const { verify, calls } = fakeVerify(true);

    await expect(
      downloadFfmpegBinaries({ targetDir, url: `${baseUrl}/evil.zip`, verifyBinaries: verify }),
    ).rejects.toMatchObject({
      name: 'FfmpegDownloadError',
      stage: 'extracting',
      message: expect.stringContaining('path traversal'),
    });
    expect(calls).toEqual([]);
    expect(existsSync(targetDir)).toBe(false);
    expect(existsSync(path.join(tempRoot, 'evil.txt'))).toBe(false);
    expect(existsSync(path.join(os.tmpdir(), 'evil.txt'))).toBe(false);
  });

  it('rejects ZIP entries with absolute or backslash-traversal paths', async () => {
    const archive = buildRawStoredZip([
      { name: 'ffmpeg-test\\..\\..\\evil.txt', data: Buffer.from('pwned') },
    ]);
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/evil.zip') {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(archive.length) });
        res.end(archive);
        return;
      }
      res.writeHead(404).end('not found');
    });
    const { verify, calls } = fakeVerify(true);

    await expect(
      downloadFfmpegBinaries({ targetDir, url: `${baseUrl}/evil.zip`, verifyBinaries: verify }),
    ).rejects.toMatchObject({
      name: 'FfmpegDownloadError',
      stage: 'extracting',
      message: expect.stringContaining('path traversal'),
    });
    expect(calls).toEqual([]);
    expect(existsSync(targetDir)).toBe(false);
  });

  it('rolls back installed binaries when post-install verification fails', async () => {
    const archive = buildArchiveBuffer();
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/ffmpeg.zip') {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(archive.length) });
        res.end(archive);
        return;
      }
      res.writeHead(404).end('not found');
    });
    const { verify } = fakeVerify(false);

    await expect(
      downloadFfmpegBinaries({ targetDir, url: `${baseUrl}/ffmpeg.zip`, verifyBinaries: verify }),
    ).rejects.toMatchObject({
      name: 'FfmpegDownloadError',
      stage: 'extracting',
      message: expect.stringContaining('无法运行'),
    });

    if (existsSync(targetDir)) {
      expect(readdirSync(targetDir)).toEqual([]);
    }
  });

  it('exports the canonical gyan.dev download URL', () => {
    expect(DEFAULT_FFMPEG_DOWNLOAD_URL).toMatch(/^https:\/\/www\.gyan\.dev\/ffmpeg\/builds\/.+\.zip$/);
  });
});
