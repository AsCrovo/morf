import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const SECRETS_FILE_NAME = 'secrets.json';

/**
 * Minimal surface of Electron's `safeStorage` API. Injecting an adapter lets
 * unit tests exercise encryption/decryption deterministically without Electron.
 */
export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface SecretsFileV1 {
  version: 1;
  /** providerId -> base64-encoded ciphertext produced by safeStorage. */
  keys: Record<string, string>;
}

export type SecretMutationResult =
  | { ok: true; masked: string }
  | { ok: false; code: 'ENCRYPTION_UNAVAILABLE' | 'INVALID_KEY'; message: string };

export type SecretDeleteResult = { ok: true; removed: boolean };

function isSecretsFile(value: unknown): value is SecretsFileV1 {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { version?: unknown; keys?: unknown };
  if (candidate.version !== 1) return false;
  if (candidate.keys === null || typeof candidate.keys !== 'object' || Array.isArray(candidate.keys)) {
    return false;
  }
  return Object.values(candidate.keys as Record<string, unknown>).every((v) => typeof v === 'string');
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Mask an API key for display only. Never reveals more than a short suffix for
 * long keys, and completely masks short keys.
 */
export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.length <= 8) return '****';
  // Keep a recognizable prefix (up to 3 chars incl. dash) and the last 4 chars.
  const dashIndex = trimmed.indexOf('-');
  const prefix = dashIndex > 0 && dashIndex <= 4 ? trimmed.slice(0, dashIndex + 1) : '';
  const suffix = trimmed.slice(-4);
  return `${prefix}****${suffix}`;
}

/** Check whether a string looks like a previously masked value rather than a real key. */
export function isMaskedKeyValue(value: string): boolean {
  return value.includes('****');
}

export interface SecretStoreOptions {
  userDataDir: string;
  safeStorage: SafeStorageAdapter;
}

/**
 * Encrypted-at-rest API key storage. Plaintext keys are never written to disk
 * and plaintext persistence is refused whenever OS-backed encryption is not
 * available.
 */
export class SecretStore {
  readonly filePath: string;
  private readonly userDataDir: string;
  private readonly adapter: SafeStorageAdapter;
  private cache: Record<string, string> | null = null;

  constructor(options: SecretStoreOptions) {
    this.userDataDir = options.userDataDir;
    this.filePath = path.join(this.userDataDir, SECRETS_FILE_NAME);
    this.adapter = options.safeStorage;
  }

  isAvailable(): boolean {
    try {
      return this.adapter.isEncryptionAvailable() === true;
    } catch {
      return false;
    }
  }

  private readCiphertexts(): Record<string, string> {
    if (!existsSync(this.filePath)) return {};
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isSecretsFile(parsed)) return {};
      return { ...parsed.keys };
    } catch {
      return {};
    }
  }

  private load(): Record<string, string> {
    if (this.cache === null) {
      this.cache = this.readCiphertexts();
    }
    return this.cache;
  }

  private persist(ciphertexts: Record<string, string>): void {
    mkdirSync(this.userDataDir, { recursive: true });
    const file: SecretsFileV1 = { version: 1, keys: ciphertexts };
    const tempPath = `${this.filePath}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    renameSync(tempPath, this.filePath);
  }

  /**
   * Encrypt and persist an API key for the provider. Refuses to write anything
   * when OS encryption is unavailable; plaintext is never stored.
   */
  setApiKey(providerId: string, apiKey: string): SecretMutationResult {
    const trimmed = apiKey.trim();
    if (trimmed.length === 0) {
      return { ok: false, code: 'INVALID_KEY', message: 'API key must not be empty.' };
    }
    if (!this.isAvailable()) {
      return {
        ok: false,
        code: 'ENCRYPTION_UNAVAILABLE',
        message:
          'OS-backed encryption (Electron safeStorage) is unavailable. API keys cannot be stored securely and were not saved.',
      };
    }
    let ciphertext: Buffer;
    try {
      ciphertext = this.adapter.encryptString(trimmed);
    } catch (error) {
      return {
        ok: false,
        code: 'ENCRYPTION_UNAVAILABLE',
        message: `Failed to encrypt API key: ${(error as Error).message}`,
      };
    }
    // Defensive: verify the adapter actually encrypted the payload (ciphertext
    // must differ from plaintext and decrypt back to the original value).
    const encoded = ciphertext.toString('base64');
    let roundTrips = false;
    try {
      roundTrips = this.adapter.decryptString(ciphertext) === trimmed;
    } catch {
      roundTrips = false;
    }
    if (!roundTrips || encoded === trimmed || ciphertext.toString('utf8') === trimmed) {
      return {
        ok: false,
        code: 'ENCRYPTION_UNAVAILABLE',
        message: 'Encryption adapter did not securely encrypt the key; refusing to persist it.',
      };
    }
    const next = { ...clone(this.load()), [providerId]: encoded };
    this.persist(next);
    this.cache = next;
    return { ok: true, masked: maskApiKey(trimmed) };
  }

  /** Remove a stored key. Returns `{ removed: false }` when none existed. */
  deleteApiKey(providerId: string): SecretDeleteResult {
    const current = clone(this.load());
    if (!Object.prototype.hasOwnProperty.call(current, providerId)) {
      return { ok: true, removed: false };
    }
    const { [providerId]: _removed, ...rest } = current;
    this.persist(rest);
    this.cache = rest;
    return { ok: true, removed: true };
  }

  /** Remove every stored key (used by reset flows and tests). */
  clearAll(): void {
    this.persist({});
    this.cache = {};
  }

  /** Decrypt and return the plaintext key. Main-process use only. */
  getApiKey(providerId: string): string | null {
    const encoded = this.load()[providerId];
    if (encoded === undefined) return null;
    if (!this.isAvailable()) return null;
    try {
      const plain = this.adapter.decryptString(Buffer.from(encoded, 'base64'));
      return plain.length > 0 ? plain : null;
    } catch {
      return null;
    }
  }

  /**
   * Renderer-safe view: providerId -> masked preview (or null when absent).
   * Decryption is only used to derive the mask; plaintext never leaves here.
   */
  listMaskedKeys(): Record<string, string | null> {
    const ciphertexts = this.load();
    const masked: Record<string, string | null> = {};
    for (const providerId of Object.keys(ciphertexts)) {
      const plain = this.getApiKey(providerId);
      masked[providerId] = plain === null ? null : maskApiKey(plain);
    }
    return masked;
  }

  hasKey(providerId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.load(), providerId);
  }
}
