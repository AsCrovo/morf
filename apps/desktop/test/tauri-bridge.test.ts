import { describe, expect, it } from 'vitest';

import { MORF_COMMANDS, MORF_EVENTS } from '../src/shared/channels';
import { createTauriApi, getMorfApi } from '../src/renderer/src/bridge/tauri-api';

/**
 * These tests run in Node without a Tauri runtime. They verify that the bridge
 * degrades gracefully (every invoke resolves to an `IpcResult` envelope rather
 * than throwing a native binding error) and that the command/event constants
 * stay in the exact snake_case / event-name shape the Rust host exports.
 */
describe('Tauri bridge contract', () => {
  it('uses snake_case command names matching #[tauri::command] handlers', () => {
    const commands = Object.values(MORF_COMMANDS);
    expect(commands).toContain('env_detect');
    expect(commands).toContain('env_download_ffmpeg');
    expect(commands).toContain('queue_enqueue');
    expect(commands).toContain('preset_render');
    expect(commands).toContain('settings_set_api_key');
    expect(commands).toContain('shell_pick_files');
    expect(commands).toContain('plan_cancel');
    for (const command of commands) {
      expect(command).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('uses valid Tauri event names (alphanumerics, `-`, `/`, `:`, `_`)', () => {
    for (const eventName of Object.values(MORF_EVENTS)) {
      expect(eventName).toMatch(/^[A-Za-z0-9\-/:_]+$/);
    }
  });

  it('normalizes invoke rejections outside Tauri into IpcResult errors', async () => {
    const api = createTauriApi();
    const env = await api.env.detect({});
    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.error.code).toBe('IPC_TRANSPORT_ERROR');
      expect(env.error.message.length).toBeGreaterThan(0);
    }
    const settings = await api.settings.get();
    expect(settings).toHaveProperty('ok', false);
  });

  it('returns no-op unsubscribers for event subscriptions outside Tauri', () => {
    const api = createTauriApi();
    const offProgress = api.env.onDownloadProgress(() => undefined);
    const offQueue = api.queue.onEvent(() => undefined);
    const offSnapshot = api.queue.onSnapshot(() => undefined);
    const offDrag = api.onDragDrop(() => undefined);
    expect(() => offProgress()).not.toThrow();
    expect(() => offQueue()).not.toThrow();
    expect(() => offSnapshot()).not.toThrow();
    expect(() => offDrag()).not.toThrow();
  });

  it('reports window controls unavailable outside the Tauri runtime', async () => {
    const api = createTauriApi();
    const result = await api.window.isMaximized();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('WINDOW_UNAVAILABLE');
    }
  });

  it('exposes plan.cancel through the bridge and degrades gracefully outside Tauri', async () => {
    const api = createTauriApi();
    expect(typeof api.plan.cancel).toBe('function');
    const result = await api.plan.cancel();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('IPC_TRANSPORT_ERROR');
    }
  });

  it('exposes a singleton bridge on window.morf via getMorfApi', () => {
    const fakeWindow: Record<string, unknown> = {};
    const previous = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = fakeWindow;
    try {
      // Provide minimal document-like stubs the same way a jsdom-less test would.
      const first = getMorfApi();
      expect(fakeWindow['morf']).toBeDefined();
      const second = getMorfApi();
      expect(second).toBe(first);
    } finally {
      if (previous === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = previous;
    }
  });
});
