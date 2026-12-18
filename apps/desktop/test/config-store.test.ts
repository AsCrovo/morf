import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CONFIG_FILE_NAME,
  ConfigStore,
  DEFAULT_OUTPUT_SUBFOLDER,
  createDefaultConfig,
  defaultProviderConfigs,
} from '../src/main/config-store';

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'morf-config-test-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('ConfigStore defaults', () => {
  it('returns sensible defaults on first launch without writing until load persists them', () => {
    const store = new ConfigStore({ userDataDir: tempDir });
    const config = store.load();

    expect(config.activeProviderId).toBe('ollama-local');
    expect(config.outputDirMode).toBe('same-dir-subfolder');
    expect(config.outputSubfolder).toBe(DEFAULT_OUTPUT_SUBFOLDER);
    expect(config.conflictPolicy).toBe('rename');
    expect(config.concurrency).toBe(1);
    expect(config.executionMode).toBe('confirm');
    expect(config.autoRepair).toBe(true);
    expect(config.maxRepairAttempts).toBe(2);
    expect(config.useHardwareAccel).toBe(true);
    expect(config.theme).toBe('dark');
    expect(config.ffmpegPath).toBe('');
    expect(config.ffprobePath).toBe('');
    expect(config.customOutputDir).toBe('');

    const providerIds = config.providers.map((provider) => provider.id);
    expect(providerIds).toEqual(['openai-default', 'ollama-local', 'anthropic-default', 'gemini-default']);
    expect(config.providers.find((p) => p.id === 'ollama-local')?.kind).toBe('ollama');
    expect(config.providers.find((p) => p.id === 'ollama-local')?.baseUrl).toBe('http://127.0.0.1:11434');
    expect(config.providers.find((p) => p.id === 'openai-default')?.kind).toBe('openai-compatible');
    expect(config.providers.find((p) => p.id === 'anthropic-default')?.kind).toBe('anthropic');
    expect(config.providers.find((p) => p.id === 'gemini-default')?.kind).toBe('gemini');

    // Defaults were persisted to disk.
    const diskPath = path.join(tempDir, CONFIG_FILE_NAME);
    expect(existsSync(diskPath)).toBe(true);
    const onDisk = JSON.parse(readFileSync(diskPath, 'utf8')) as { theme: string };
    expect(onDisk.theme).toBe('dark');
  });

  it('exposes provider templates and defaults that are independent fresh objects', () => {
    const a = defaultProviderConfigs();
    const b = defaultProviderConfigs();
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    a[0]!.model = 'changed';
    expect(b[0]!.model).not.toBe('changed');

    const d1 = createDefaultConfig();
    const d2 = createDefaultConfig();
    expect(d1).toEqual(d2);
    d1.providers = [];
    expect(d2.providers.length).toBe(4);
  });
});

describe('ConfigStore updates & persistence', () => {
  it('applies partial updates and persists a roundtrip through a fresh store instance', () => {
    const store = new ConfigStore({ userDataDir: tempDir });
    store.load();

    const updated = store.update({
      theme: 'light',
      concurrency: 3,
      outputDirMode: 'custom',
      customOutputDir: 'C:\\media\\out',
      conflictPolicy: 'overwrite',
    });
    expect(updated.theme).toBe('light');
    expect(updated.concurrency).toBe(3);
    expect(updated.outputDirMode).toBe('custom');
    expect(updated.customOutputDir).toBe('C:\\media\\out');
    expect(updated.conflictPolicy).toBe('overwrite');
    // Untouched fields keep their defaults.
    expect(updated.outputSubfolder).toBe(DEFAULT_OUTPUT_SUBFOLDER);
    expect(updated.autoRepair).toBe(true);

    const reloaded = new ConfigStore({ userDataDir: tempDir }).load();
    expect(reloaded).toEqual(updated);
  });

  it('rejects invalid partial updates without mutating or persisting them', () => {
    const store = new ConfigStore({ userDataDir: tempDir });
    const before = store.load();

    expect(() => store.update({ concurrency: 9 })).toThrow(/Invalid config update/);
    expect(() => store.update({ theme: 'neon' })).toThrow(/Invalid config update/);
    expect(() => store.update({ unknownField: true })).toThrow(/Invalid config update/);
    expect(store.get()).toEqual(before);
  });

  it('keeps activeProviderId valid when providers change', () => {
    const store = new ConfigStore({ userDataDir: tempDir });
    store.load();

    const providers = defaultProviderConfigs().filter((provider) => provider.id !== 'ollama-local');
    const updated = store.update({ providers });
    expect(updated.providers.some((provider) => provider.id === 'ollama-local')).toBe(false);
    expect(updated.providers.some((provider) => provider.id === updated.activeProviderId)).toBe(true);
  });

  it('resolves active provider and named providers', () => {
    const store = new ConfigStore({ userDataDir: tempDir });
    store.load();
    expect(store.getActiveProvider().id).toBe('ollama-local');
    expect(store.getProvider('anthropic-default')?.kind).toBe('anthropic');
    expect(store.getProvider('missing')).toBeUndefined();
  });
});

describe('ConfigStore corrupted JSON recovery', () => {
  it('recovers from unparseable JSON, backs up the corrupt file, and persists defaults', () => {
    const diskPath = path.join(tempDir, CONFIG_FILE_NAME);
    writeFileSync(diskPath, '{ this is not valid json', 'utf8');

    const store = new ConfigStore({ userDataDir: tempDir });
    const config = store.load();

    expect(config).toEqual(createDefaultConfig());
    const files = readdirSync(tempDir);
    expect(files.some((name) => name.startsWith(`${CONFIG_FILE_NAME}.corrupt-`))).toBe(true);
    expect(files).toContain(CONFIG_FILE_NAME);
    // The newly written file is valid JSON matching defaults.
    expect(JSON.parse(readFileSync(diskPath, 'utf8'))).toEqual(createDefaultConfig());
  });

  it('recovers from schema-invalid JSON (e.g. wrong types) without crashing', () => {
    writeFileSync(path.join(tempDir, CONFIG_FILE_NAME), JSON.stringify({ theme: 'dark', concurrency: 'lots' }), 'utf8');

    const store = new ConfigStore({ userDataDir: tempDir });
    const config = store.load();
    expect(config.concurrency).toBe(1);
    expect(config.providers.length).toBe(4);
  });

  it('recovers when a persisted config has an empty providers list by restoring templates', () => {
    writeFileSync(
      path.join(tempDir, CONFIG_FILE_NAME),
      JSON.stringify({ ...createDefaultConfig(), providers: [] }),
      'utf8',
    );
    const store = new ConfigStore({ userDataDir: tempDir });
    const config = store.load();
    expect(config.providers.length).toBe(4);
    expect(config.providers.some((provider) => provider.id === config.activeProviderId)).toBe(true);
  });
});
