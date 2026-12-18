import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BUILTIN_PRESETS } from '@morf/core';
import type { PresetTemplate } from '@morf/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PRESETS_FILE_NAME, PresetStore } from '../src/main/preset-store';

let tempDir: string;

function customPreset(overrides: Partial<PresetTemplate> = {}): PresetTemplate {
  return {
    version: 'morf-preset-v1',
    id: 'my-custom-preset',
    name: 'My Custom Preset',
    description: 'A user-authored preset',
    category: 'custom',
    mode: 'per_file',
    outputExt: 'mp4',
    outputSuffix: '_custom',
    argvTemplate: ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
    parameters: [],
    ...overrides,
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'morf-presets-test-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('PresetStore builtins + custom merge', () => {
  it('lists all built-in presets first when no custom presets exist', () => {
    const store = new PresetStore({ userDataDir: tempDir });
    const presets = store.list();
    expect(presets).toHaveLength(BUILTIN_PRESETS.length);
    expect(presets.map((p) => p.id)).toEqual(BUILTIN_PRESETS.map((p) => p.id));
    expect(store.isBuiltin('editing-mp4-h264')).toBe(true);
    expect(store.isBuiltin('my-custom-preset')).toBe(false);
  });

  it('saves, updates, and deletes custom presets while preserving built-ins', () => {
    const store = new PresetStore({ userDataDir: tempDir });
    const created = store.save(customPreset());
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.presets).toHaveLength(BUILTIN_PRESETS.length + 1);
      expect(created.presets.some((p) => p.id === 'my-custom-preset')).toBe(true);
      expect(created.presets[0]?.id).toBe(BUILTIN_PRESETS[0]?.id);
    }

    // Update in place (no duplicate).
    const updated = store.save(customPreset({ name: 'Renamed Custom' }));
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      const matches = updated.presets.filter((p) => p.id === 'my-custom-preset');
      expect(matches).toHaveLength(1);
      expect(matches[0]?.name).toBe('Renamed Custom');
    }

    // Persisted on disk and visible to a new store instance.
    const disk = JSON.parse(readFileSync(path.join(tempDir, PRESETS_FILE_NAME), 'utf8')) as {
      version: number;
      presets: PresetTemplate[];
    };
    expect(disk.version).toBe(1);
    expect(disk.presets).toHaveLength(1);
    expect(disk.presets[0]?.id).toBe('my-custom-preset');
    expect(new PresetStore({ userDataDir: tempDir }).list()).toHaveLength(BUILTIN_PRESETS.length + 1);

    const removed = store.remove('my-custom-preset');
    expect(removed.ok).toBe(true);
    if (removed.ok) {
      expect(removed.presets).toHaveLength(BUILTIN_PRESETS.length);
      expect(removed.presets.some((p) => p.id === 'my-custom-preset')).toBe(false);
    }
    expect(store.remove('my-custom-preset').ok).toBe(false);
  });

  it('prevents deleting or overwriting built-in presets', () => {
    const store = new PresetStore({ userDataDir: tempDir });
    const builtinId = BUILTIN_PRESETS[0]!.id;

    const deleteResult = store.remove(builtinId);
    expect(deleteResult.ok).toBe(false);
    if (!deleteResult.ok) expect(deleteResult.code).toBe('BUILTIN_PROTECTED');

    const overwriteResult = store.save(customPreset({ id: builtinId }));
    expect(overwriteResult.ok).toBe(false);
    if (!overwriteResult.ok) expect(overwriteResult.code).toBe('BUILTIN_PROTECTED');

    expect(store.list()).toHaveLength(BUILTIN_PRESETS.length);
    expect(existsSync(path.join(tempDir, PRESETS_FILE_NAME))).toBe(false);
  });

  it('rejects invalid preset shapes on save', () => {
    const store = new PresetStore({ userDataDir: tempDir });
    const bad = { ...customPreset(), version: 'wrong-version' } as unknown;
    const result = store.save(bad);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_PRESET');
    expect(store.getCustom()).toHaveLength(0);
  });

  it('recovers gracefully from corrupt presets.json', () => {
    writeFileSync(path.join(tempDir, PRESETS_FILE_NAME), 'not-json{', 'utf8');
    const store = new PresetStore({ userDataDir: tempDir });
    expect(store.list()).toHaveLength(BUILTIN_PRESETS.length);
    expect(store.getCustom()).toHaveLength(0);
  });
});

describe('PresetStore export / import', () => {
  it('exports all or selected presets as valid JSON', () => {
    const store = new PresetStore({ userDataDir: tempDir });
    store.save(customPreset());

    const allJson = store.exportJson();
    const allParsed = JSON.parse(allJson) as { version: string; presets: PresetTemplate[] };
    expect(allParsed.version).toBe('morf-preset-v1');
    expect(allParsed.presets).toHaveLength(BUILTIN_PRESETS.length + 1);

    const oneJson = store.exportJson(['my-custom-preset']);
    const oneParsed = JSON.parse(oneJson) as { presets: PresetTemplate[] };
    expect(oneParsed.presets).toHaveLength(1);
    expect(oneParsed.presets[0]?.id).toBe('my-custom-preset');
  });

  it('imports presets, counts them, skips built-in collisions, and persists them', () => {
    const store = new PresetStore({ userDataDir: tempDir });
    const payload = JSON.stringify({
      version: 'morf-preset-v1',
      presets: [
        customPreset({ id: 'imported-a', name: 'Imported A' }),
        customPreset({ id: 'imported-b', name: 'Imported B' }),
        // Collision with a built-in id must be skipped (built-ins win).
        customPreset({ id: BUILTIN_PRESETS[0]!.id, name: 'Hijack Attempt' }),
      ],
    });

    const result = store.importJson(payload);
    expect(result.importedCount).toBe(2);
    expect(result.presets).toHaveLength(BUILTIN_PRESETS.length + 2);
    expect(result.presets.some((p) => p.id === 'imported-a')).toBe(true);
    // Built-in name is untouched.
    expect(result.presets.find((p) => p.id === BUILTIN_PRESETS[0]!.id)?.name).toBe(BUILTIN_PRESETS[0]!.name);
    expect(store.getCustom().map((p) => p.id).sort()).toEqual(['imported-a', 'imported-b']);
  });

  it('rejects invalid JSON payloads on import', () => {
    const store = new PresetStore({ userDataDir: tempDir });
    expect(() => store.importJson('{ not json')).toThrow(/Invalid presets JSON/);
    expect(() => store.importJson(JSON.stringify({ presets: [{ id: 'broken' }] }))).toThrow(/Invalid preset/);
    expect(() => store.importJson(JSON.stringify({ nothing: true }))).toThrow(/presets/);
    expect(store.getCustom()).toHaveLength(0);
  });

  it('roundtrips an export through import into a fresh store', () => {
    const source = new PresetStore({ userDataDir: tempDir });
    source.save(customPreset({ id: 'roundtrip-preset', name: 'Roundtrip' }));
    const json = source.exportJson(['roundtrip-preset']);

    const otherDir = mkdtempSync(path.join(os.tmpdir(), 'morf-presets-import-'));
    try {
      const target = new PresetStore({ userDataDir: otherDir });
      const result = target.importJson(json);
      expect(result.importedCount).toBe(1);
      const imported = target.getById('roundtrip-preset');
      expect(imported?.name).toBe('Roundtrip');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});
