import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_SCAN_DEPTH,
  SUPPORTED_MEDIA_EXTENSIONS,
  expandMediaPaths,
  isSupportedMediaFile,
} from '../src/main/media-scanner';

let root: string;

function touch(relativePath: string): string {
  const full = path.join(root, relativePath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, 'x', 'utf8');
  return full;
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'morf-scanner-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('isSupportedMediaFile / whitelist', () => {
  it('covers the required video, audio, and image extensions', () => {
    const expected = [
      '.mp4',
      '.mkv',
      '.mov',
      '.avi',
      '.webm',
      '.flv',
      '.ts',
      '.m4v',
      '.mp3',
      '.wav',
      '.flac',
      '.aac',
      '.m4a',
      '.ogg',
      '.opus',
      '.png',
      '.jpg',
      '.jpeg',
      '.webp',
      '.avif',
      '.gif',
      '.bmp',
      '.tiff',
    ];
    for (const ext of expected) {
      expect(SUPPORTED_MEDIA_EXTENSIONS.has(ext), ext).toBe(true);
      expect(isSupportedMediaFile(`/media/file${ext}`), ext).toBe(true);
      expect(isSupportedMediaFile(`/media/file${ext.toUpperCase()}`), ext).toBe(true);
    }
  });

  it('rejects non-media and sidecar subtitles / text files', () => {
    for (const ext of ['.txt', '.json', '.srt', '.ass', '.pdf', '.exe', '.zip', '']) {
      expect(isSupportedMediaFile(`/media/file${ext}`), ext).toBe(false);
    }
  });
});

describe('expandMediaPaths', () => {
  it('recursively scans folders, keeps only whitelisted media, and deduplicates normalized paths', async () => {
    const video = touch('movies/clip.MP4');
    const nestedAudio = touch('movies/audio/track.flac');
    const deepImage = touch('movies/a/b/c/poster.webp');
    touch('movies/readme.txt');
    touch('movies/subtitles.srt');
    touch('movies/notes.json');

    // Mix of folder, explicit file, duplicate relative spellings, and missing path.
    const result = await expandMediaPaths(
      [
        path.join(root, 'movies'),
        video,
        path.join(root, 'movies', '..', 'movies', 'clip.MP4'),
        path.join(root, 'does-not-exist'),
      ],
    );

    expect(result.filePaths).toEqual([deepImage, nestedAudio, video].sort((a, b) => a.localeCompare(b)));
    // No duplicates regardless of input spelling/casing differences on Windows.
    expect(new Set(result.filePaths.map((p) => p.toLowerCase())).size).toBe(result.filePaths.length);
    expect(result.missingPaths).toHaveLength(1);
  });

  it('deduplicates the same file passed directly and via folder scan', async () => {
    const file = touch('one/clip.mkv');
    const result = await expandMediaPaths([file, path.join(root, 'one')]);
    expect(result.filePaths).toEqual([file]);
  });

  it('enforces the maxDepth limit of 5 by default', async () => {
    // Depth 0: root dir -> scan root files.
    const depth0 = touch('d0.mp4');
    // Nest files progressively deeper under nested directories.
    const depth1 = touch('l1/file.mp4');
    const depth2 = touch('l1/l2/file.mp4');
    const depth5 = touch('l1/l2/l3/l4/l5/file.mp4');
    // Depth 6 requires traversing into l5 then into l6, which exceeds maxDepth.
    touch('l1/l2/l3/l4/l5/l6/too-deep.mp4');

    const result = await expandMediaPaths([root]);

    expect(MAX_SCAN_DEPTH).toBe(5);
    expect(result.filePaths).toContain(depth0);
    expect(result.filePaths).toContain(depth1);
    expect(result.filePaths).toContain(depth2);
    expect(result.filePaths).toContain(depth5);
    expect(result.filePaths.some((p) => p.includes('too-deep'))).toBe(false);
    expect(result.filePaths).toHaveLength(4);
  });

  it('respects a custom maxDepth override', async () => {
    const depth1 = touch('a/file.mp4');
    const depth2 = touch('a/b/file.mp4');
    const result = await expandMediaPaths([root], { maxDepth: 1 });
    expect(result.filePaths).toEqual([depth1]);
    expect(result.filePaths).not.toContain(depth2);
  });

  it('filters out explicit files with unsupported extensions', async () => {
    const txt = touch('notes.txt');
    const srt = touch('subs.srt');
    const mp4 = touch('clip.mp4');
    const result = await expandMediaPaths([txt, srt, mp4]);
    expect(result.filePaths).toEqual([mp4]);
  });

  it('skips empty or non-string input entries safely', async () => {
    const result = await expandMediaPaths(['', '   ']);
    expect(result.filePaths).toEqual([]);
  });
});
