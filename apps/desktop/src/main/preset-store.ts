import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { BUILTIN_PRESETS, PresetTemplateSchema, exportPresetsJson, importPresetsJson } from '@morf/core';
import type { PresetTemplate } from '@morf/core';

export const PRESETS_FILE_NAME = 'presets.json';
const PRESETS_FILE_VERSION = 1;

interface PresetsFileV1 {
  version: 1;
  presets: PresetTemplate[];
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPresetsFile(value: unknown): value is PresetsFileV1 {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { version?: unknown; presets?: unknown };
  return candidate.version === 1 && Array.isArray(candidate.presets);
}

export interface PresetStoreOptions {
  userDataDir: string;
  /** Optional override of built-ins (tests). Defaults to @morf/core BUILTIN_PRESETS. */
  builtins?: PresetTemplate[];
}

export type PresetMutationResult =
  | { ok: true; presets: PresetTemplate[] }
  | { ok: false; code: 'BUILTIN_PROTECTED' | 'NOT_FOUND' | 'INVALID_PRESET' | 'INVALID_IMPORT'; message: string };

export class PresetStore {
  readonly filePath: string;
  private readonly userDataDir: string;
  private readonly builtins: PresetTemplate[];
  private cache: PresetTemplate[] | null = null;

  constructor(options: PresetStoreOptions) {
    this.userDataDir = options.userDataDir;
    this.filePath = path.join(this.userDataDir, PRESETS_FILE_NAME);
    this.builtins = (options.builtins ?? BUILTIN_PRESETS).map((preset) => PresetTemplateSchema.parse(preset));
  }

  private readCustomFromDisk(): { presets: PresetTemplate[]; recovered: boolean } {
    if (!existsSync(this.filePath)) return { presets: [], recovered: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch {
      return { presets: [], recovered: true };
    }
    if (!isPresetsFile(parsed)) return { presets: [], recovered: true };
    const valid: PresetTemplate[] = [];
    let recovered = false;
    for (const item of parsed.presets) {
      const result = PresetTemplateSchema.safeParse(item);
      if (result.success) valid.push(result.data);
      else recovered = true;
    }
    return { presets: valid, recovered };
  }

  private backupCorruptedFile(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      renameSync(this.filePath, `${this.filePath}.corrupt-${stamp}.bak`);
    } catch {
      // Best effort only.
    }
  }

  private loadCustom(): PresetTemplate[] {
    if (this.cache !== null) return this.cache;
    const { presets, recovered } = this.readCustomFromDisk();
    if (recovered) this.backupCorruptedFile();
    this.cache = presets;
    return presets;
  }

  private persist(custom: PresetTemplate[]): void {
    mkdirSync(this.userDataDir, { recursive: true });
    const file: PresetsFileV1 = { version: 1, presets: custom };
    const tempPath = `${this.filePath}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    renameSync(tempPath, this.filePath);
    this.cache = custom;
  }

  getBuiltins(): PresetTemplate[] {
    return clone(this.builtins);
  }

  getCustom(): PresetTemplate[] {
    return clone(this.loadCustom());
  }

  isBuiltin(id: string): boolean {
    return this.builtins.some((preset) => preset.id === id);
  }

  /** Built-ins first, then user presets; a custom preset may not shadow a built-in id. */
  list(): PresetTemplate[] {
    const custom = this.loadCustom();
    return [...clone(this.builtins), ...clone(custom)];
  }

  getById(id: string): PresetTemplate | undefined {
    return this.list().find((preset) => preset.id === id);
  }

  /** Create or update a custom preset. Built-in ids are protected from mutation. */
  save(rawPreset: unknown): PresetMutationResult {
    const parsed = PresetTemplateSchema.safeParse(rawPreset);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
        .join('; ');
      return { ok: false, code: 'INVALID_PRESET', message: `Invalid preset: ${detail}` };
    }
    const preset = parsed.data;
    if (this.isBuiltin(preset.id)) {
      return {
        ok: false,
        code: 'BUILTIN_PROTECTED',
        message: `Preset "${preset.id}" is a built-in preset and cannot be overwritten. Save it under a new id to customize it.`,
      };
    }
    const custom = clone(this.loadCustom());
    const index = custom.findIndex((entry) => entry.id === preset.id);
    if (index >= 0) custom[index] = preset;
    else custom.push(preset);
    this.persist(custom);
    return { ok: true, presets: this.list() };
  }

  /** Delete a custom preset. Built-ins cannot be deleted. */
  remove(id: string): PresetMutationResult {
    if (this.isBuiltin(id)) {
      return {
        ok: false,
        code: 'BUILTIN_PROTECTED',
        message: `Preset "${id}" is a built-in preset and cannot be deleted.`,
      };
    }
    const custom = clone(this.loadCustom());
    const index = custom.findIndex((entry) => entry.id === id);
    if (index < 0) {
      return { ok: false, code: 'NOT_FOUND', message: `Custom preset "${id}" was not found.` };
    }
    custom.splice(index, 1);
    this.persist(custom);
    return { ok: true, presets: this.list() };
  }

  exportJson(ids?: string[]): string {
    const all = this.list();
    const selected =
      ids === undefined || ids.length === 0
        ? all
        : all.filter((preset) => ids.includes(preset.id));
    return exportPresetsJson(selected);
  }

  /**
   * Import presets from JSON. Incoming presets that collide with a built-in id
   * are skipped (built-ins win); matching custom ids are replaced.
   */
  importJson(jsonText: string): { importedCount: number; presets: PresetTemplate[] } {
    const incoming = importPresetsJson(jsonText);
    const custom = clone(this.loadCustom());
    let importedCount = 0;
    for (const preset of incoming) {
      if (this.isBuiltin(preset.id)) continue;
      const index = custom.findIndex((entry) => entry.id === preset.id);
      if (index >= 0) custom[index] = preset;
      else custom.push(preset);
      importedCount += 1;
    }
    this.persist(custom);
    return { importedCount, presets: this.list() };
  }
}
