import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { ProviderConfig } from '@morf/core';

import { AppConfigPatchSchema, AppConfigSchema } from '../shared/ipc';
import type { AppConfig, AppConfigPatch } from '../shared/ipc';

export const CONFIG_FILE_NAME = 'config.json';

export const DEFAULT_OUTPUT_SUBFOLDER = 'morf-output';

/**
 * Provider templates pre-populated on first launch. No secrets are ever stored
 * here — API keys live exclusively in the encrypted secret store.
 */
export function defaultProviderConfigs(): ProviderConfig[] {
  return [
    {
      id: 'openai-default',
      name: 'OpenAI-compatible endpoint',
      kind: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      temperature: 0.2,
      timeoutMs: 60_000,
    },
    {
      id: 'ollama-local',
      name: 'Ollama (local)',
      kind: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'llama3.1:8b',
      temperature: 0.2,
      timeoutMs: 120_000,
    },
    {
      id: 'anthropic-default',
      name: 'Anthropic',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3-5-haiku-latest',
      temperature: 0.2,
      timeoutMs: 60_000,
    },
    {
      id: 'gemini-default',
      name: 'Google Gemini',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.0-flash',
      temperature: 0.2,
      timeoutMs: 60_000,
    },
  ];
}

export function createDefaultConfig(): AppConfig {
  return {
    providers: defaultProviderConfigs(),
    activeProviderId: 'ollama-local',
    outputDirMode: 'same-dir-subfolder',
    outputSubfolder: DEFAULT_OUTPUT_SUBFOLDER,
    customOutputDir: '',
    conflictPolicy: 'rename',
    concurrency: 1,
    executionMode: 'confirm',
    autoRepair: true,
    maxRepairAttempts: 2,
    useHardwareAccel: true,
    theme: 'dark',
    ffmpegPath: '',
    ffprobePath: '',
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Drop keys explicitly set to `undefined` so exactOptionalPropertyTypes stay honest. */
function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) result[key] = entry;
  }
  return result as Partial<T>;
}

/**
 * Ensure persisted config stays usable when provider ids or the active provider
 * reference were edited externally.
 */
function normalizeConfig(config: AppConfig): AppConfig {
  const normalized = clone(config);
  if (normalized.providers.length === 0) {
    normalized.providers = defaultProviderConfigs();
  }
  const hasActive = normalized.providers.some((provider) => provider.id === normalized.activeProviderId);
  if (!hasActive) {
    normalized.activeProviderId = normalized.providers[0]?.id ?? 'openai-default';
  }
  if (normalized.outputSubfolder.trim().length === 0) {
    normalized.outputSubfolder = DEFAULT_OUTPUT_SUBFOLDER;
  }
  return normalized;
}

export interface ConfigStoreOptions {
  /** Directory where `config.json` is written (typically `app.getPath('userData')`). */
  userDataDir: string;
}

export class ConfigStore {
  readonly filePath: string;
  private readonly userDataDir: string;
  private cache: AppConfig | null = null;

  constructor(options: ConfigStoreOptions) {
    this.userDataDir = options.userDataDir;
    this.filePath = path.join(this.userDataDir, CONFIG_FILE_NAME);
  }

  private readFromDisk(): { config: AppConfig; recovered: boolean } {
    if (!existsSync(this.filePath)) {
      return { config: createDefaultConfig(), recovered: false };
    }
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return { config: createDefaultConfig(), recovered: true };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return { config: createDefaultConfig(), recovered: true };
    }
    const parsed = AppConfigSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return { config: createDefaultConfig(), recovered: true };
    }
    return { config: normalizeConfig(parsed.data), recovered: false };
  }

  private backupCorruptedFile(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = `${this.filePath}.corrupt-${stamp}.bak`;
      renameSync(this.filePath, backupPath);
    } catch {
      // Best effort: recovery must never crash the app.
    }
  }

  private writeToDisk(config: AppConfig): void {
    mkdirSync(this.userDataDir, { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    renameSync(tempPath, this.filePath);
  }

  /** Load (or reload) config, falling back to defaults on corruption. */
  load(): AppConfig {
    if (!existsSync(this.filePath)) {
      // First launch: persist clean defaults so subsequent runs read from disk.
      const defaults = normalizeConfig(createDefaultConfig());
      try {
        this.writeToDisk(defaults);
      } catch {
        // If the directory is unwritable, keep in-memory defaults.
      }
      this.cache = defaults;
      return clone(defaults);
    }
    const { config, recovered } = this.readFromDisk();
    if (recovered) {
      // Preserve the unreadable file for inspection, then persist clean defaults.
      this.backupCorruptedFile();
      const defaults = normalizeConfig(config);
      try {
        this.writeToDisk(defaults);
      } catch {
        // If the directory is unwritable, keep in-memory defaults.
      }
      this.cache = defaults;
      return clone(defaults);
    }
    this.cache = config;
    return clone(config);
  }

  get(): AppConfig {
    if (this.cache === null) {
      return this.load();
    }
    return clone(this.cache);
  }

  /** Apply a validated partial update, persist, and return the merged config. */
  update(patch: unknown): AppConfig {
    const parsed = AppConfigPatchSchema.safeParse(patch);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid config update: ${detail}`);
    }
    const current = this.get();
    const merged = normalizeConfig({ ...current, ...stripUndefined(parsed.data as Record<string, unknown>) });
    const validated = AppConfigSchema.parse(merged);
    this.writeToDisk(validated);
    this.cache = validated;
    return clone(validated);
  }

  /** Replace config wholesale (used by tests and reset flows). */
  replace(config: AppConfig): AppConfig {
    const validated = normalizeConfig(AppConfigSchema.parse(config));
    this.writeToDisk(validated);
    this.cache = validated;
    return clone(validated);
  }

  getProvider(providerId: string): ProviderConfig | undefined {
    return this.get().providers.find((provider) => provider.id === providerId);
  }

  getActiveProvider(): ProviderConfig {
    const config = this.get();
    const found = config.providers.find((provider) => provider.id === config.activeProviderId);
    if (found) return found;
    const fallback = config.providers[0];
    if (!fallback) throw new Error('No providers configured.');
    return fallback;
  }
}
