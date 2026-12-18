import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SafeStorageAdapter } from '../src/main/secret-store';
import { SECRETS_FILE_NAME, SecretStore, isMaskedKeyValue, maskApiKey } from '../src/main/secret-store';

/**
 * Deterministic test double for Electron's safeStorage. Encryption is a simple
 * reversible XOR + prefix so tests can prove plaintext never hits disk.
 */
function createMockSafeStorage(options: { available?: boolean } = {}): {
  adapter: SafeStorageAdapter;
  available: boolean;
} {
  const key = 0x5a;
  const available = options.available ?? true;
  const state = { available };
  const adapter: SafeStorageAdapter = {
    isEncryptionAvailable: () => state.available,
    encryptString: (plain: string) => {
      if (!state.available) throw new Error('encryption unavailable');
      const source = Buffer.from(`morf-enc:${plain}`, 'utf8');
      const out = Buffer.alloc(source.length);
      for (let i = 0; i < source.length; i += 1) out[i] = (source[i] as number) ^ key;
      return out;
    },
    decryptString: (encrypted: Buffer) => {
      if (!state.available) throw new Error('encryption unavailable');
      const out = Buffer.alloc(encrypted.length);
      for (let i = 0; i < encrypted.length; i += 1) out[i] = (encrypted[i] as number) ^ key;
      const decoded = out.toString('utf8');
      if (!decoded.startsWith('morf-enc:')) throw new Error('bad ciphertext');
      return decoded.slice('morf-enc:'.length);
    },
  };
  return { adapter, available };
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'morf-secrets-test-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('maskApiKey', () => {
  it('masks long keys keeping a recognizable prefix and last 4 characters', () => {
    expect(maskApiKey('sk-proj-abcdefghijklmnop1234')).toBe('sk-****1234');
    expect(maskApiKey('sk-1234567890')).toBe('sk-****7890');
    expect(maskApiKey('abcdefghijklmnop')).toBe('****mnop');
  });

  it('fully masks short keys and handles empty input', () => {
    expect(maskApiKey('short')).toBe('****');
    expect(maskApiKey('12345678')).toBe('****');
    expect(maskApiKey('')).toBe('');
    expect(maskApiKey('   ')).toBe('');
    expect(maskApiKey('123456789')).not.toContain('12345');
  });

  it('never returns a string that reveals the full key', () => {
    const secret = 'sk-live-supersecretvalue-9876';
    const masked = maskApiKey(secret);
    expect(masked).not.toBe(secret);
    expect(masked).not.toContain('supersecretvalue');
    expect(isMaskedKeyValue(masked)).toBe(true);
    expect(isMaskedKeyValue(secret)).toBe(false);
  });
});

describe('SecretStore encrypted persistence', () => {
  it('encrypts, persists ciphertext, and decrypts a roundtrip', () => {
    const { adapter } = createMockSafeStorage();
    const store = new SecretStore({ userDataDir: tempDir, safeStorage: adapter });
    const plaintext = 'sk-test-secret-value-ABCD1234';

    expect(store.isAvailable()).toBe(true);
    const result = store.setApiKey('openai-default', plaintext);
    expect(result).toEqual({ ok: true, masked: 'sk-****1234' });

    const filePath = path.join(tempDir, SECRETS_FILE_NAME);
    expect(existsSync(filePath)).toBe(true);
    const raw = readFileSync(filePath, 'utf8');
    // The plaintext key must NEVER appear on disk.
    expect(raw).not.toContain(plaintext);
    expect(raw).not.toContain(Buffer.from(plaintext, 'utf8').toString('base64'));

    // Decryption returns the original plaintext.
    expect(store.getApiKey('openai-default')).toBe(plaintext);

    // A fresh store instance reads the persisted ciphertext.
    const reopened = new SecretStore({ userDataDir: tempDir, safeStorage: adapter });
    expect(reopened.getApiKey('openai-default')).toBe(plaintext);
  });

  it('lists only masked previews and never leaks plaintext', () => {
    const { adapter } = createMockSafeStorage();
    const store = new SecretStore({ userDataDir: tempDir, safeStorage: adapter });
    store.setApiKey('openai-default', 'sk-aaaaaaaaaaaaaaaa1111');
    store.setApiKey('anthropic-default', 'sk-ant-bbbbbbbbbbbb2222');

    const masked = store.listMaskedKeys();
    expect(masked).toEqual({
      'openai-default': 'sk-****1111',
      'anthropic-default': 'sk-****2222',
    });
    const serialized = JSON.stringify(masked);
    expect(serialized).not.toContain('aaaaaaaaaaaaaaaa');
    expect(serialized).not.toContain('bbbbbbbbbbbb');
  });

  it('deletes stored keys and reports whether anything was removed', () => {
    const { adapter } = createMockSafeStorage();
    const store = new SecretStore({ userDataDir: tempDir, safeStorage: adapter });
    store.setApiKey('gemini-default', 'sk-gemini-key-9876');

    expect(store.deleteApiKey('gemini-default')).toEqual({ ok: true, removed: true });
    expect(store.getApiKey('gemini-default')).toBeNull();
    expect(store.listMaskedKeys()).toEqual({});
    expect(store.deleteApiKey('gemini-default')).toEqual({ ok: true, removed: false });

    // Persisted file no longer holds the ciphertext.
    const raw = readFileSync(path.join(tempDir, SECRETS_FILE_NAME), 'utf8');
    expect(JSON.parse(raw)).toEqual({ version: 1, keys: {} });
  });

  it('rejects empty keys', () => {
    const { adapter } = createMockSafeStorage();
    const store = new SecretStore({ userDataDir: tempDir, safeStorage: adapter });
    const result = store.setApiKey('openai-default', '   ');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_KEY');
    expect(store.hasKey('openai-default')).toBe(false);
  });
});

describe('SecretStore when encryption is unavailable', () => {
  it('refuses to store plaintext and returns ENCRYPTION_UNAVAILABLE', () => {
    const { adapter } = createMockSafeStorage({ available: false });
    const store = new SecretStore({ userDataDir: tempDir, safeStorage: adapter });
    const plaintext = 'sk-must-not-touch-disk-1234';

    expect(store.isAvailable()).toBe(false);
    const result = store.setApiKey('openai-default', plaintext);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ENCRYPTION_UNAVAILABLE');

    // Nothing was written to disk at all.
    expect(existsSync(path.join(tempDir, SECRETS_FILE_NAME))).toBe(false);
    expect(store.getApiKey('openai-default')).toBeNull();
    expect(store.listMaskedKeys()).toEqual({});
  });

  it('returns null for decrypt when encryption becomes unavailable later', () => {
    const mock = createMockSafeStorage();
    const store = new SecretStore({ userDataDir: tempDir, safeStorage: mock.adapter });
    store.setApiKey('openai-default', 'sk-roundtrip-0000');
    expect(store.getApiKey('openai-default')).toBe('sk-roundtrip-0000');

    // Simulate OS keyring becoming unavailable between sessions.
    const { available: _unused } = mock;
    void _unused;
    const unavailableAdapter: SafeStorageAdapter = {
      isEncryptionAvailable: () => false,
      encryptString: () => {
        throw new Error('unavailable');
      },
      decryptString: () => {
        throw new Error('unavailable');
      },
    };
    const reopened = new SecretStore({ userDataDir: tempDir, safeStorage: unavailableAdapter });
    expect(reopened.getApiKey('openai-default')).toBeNull();
    expect(reopened.listMaskedKeys()).toEqual({ 'openai-default': null });
  });

  it('refuses adapter output that is not actually encrypted', () => {
    const identityAdapter: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
      decryptString: (buffer: Buffer) => buffer.toString('utf8'),
    };
    const store = new SecretStore({ userDataDir: tempDir, safeStorage: identityAdapter });
    const result = store.setApiKey('openai-default', 'plaintext-key-1234');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ENCRYPTION_UNAVAILABLE');
    expect(existsSync(path.join(tempDir, SECRETS_FILE_NAME))).toBe(false);
  });
});
