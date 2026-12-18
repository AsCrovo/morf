import { Eye, EyeOff, KeyRound, LoaderCircle, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { ProviderConfig } from '@morf/core';

import type { AppConfig } from '../../../shared/channels';
import { useMorfStore } from '../store/useMorfStore';

function ProviderCard({ provider }: { provider: ProviderConfig }): React.JSX.Element {
  const config = useMorfStore((state) => state.settings.config);
  const apiKeys = useMorfStore((state) => state.settings.apiKeys);
  const safeStorageAvailable = useMorfStore((state) => state.settings.safeStorageAvailable);
  const providerTest = useMorfStore((state) => state.settings.providerTest);
  const testingProviderId = useMorfStore((state) => state.settings.testingProviderId);
  const ollamaModels = useMorfStore((state) => state.settings.ollamaModels);
  const ollamaModelsLoading = useMorfStore((state) => state.settings.ollamaModelsLoading);
  const ollamaError = useMorfStore((state) => state.settings.ollamaError);
  const updateSettings = useMorfStore((state) => state.updateSettings);
  const setApiKey = useMorfStore((state) => state.setApiKey);
  const deleteApiKey = useMorfStore((state) => state.deleteApiKey);
  const testProvider = useMorfStore((state) => state.testProvider);
  const loadOllamaModels = useMorfStore((state) => state.loadOllamaModels);

  const [keyDraft, setKeyDraft] = useState('');
  const [showKey, setShowKey] = useState(false);

  const masked = apiKeys[provider.id] ?? null;
  const isActive = config?.activeProviderId === provider.id;
  const test = providerTest && providerTest.providerId === provider.id ? providerTest : null;

  const patchProvider = (patch: Partial<ProviderConfig>): void => {
    if (!config) return;
    const providers = config.providers.map((entry) =>
      entry.id === provider.id ? { ...entry, ...patch } : entry,
    );
    void updateSettings({ providers });
  };

  return (
    <div
      className={`rounded-lg border p-2.5 text-xs ${
        isActive ? 'border-[var(--morf-accent)]' : 'border-[var(--morf-border)]'
      }`}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void updateSettings({ activeProviderId: provider.id })}
          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
            isActive
              ? 'bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)]'
              : 'border border-[var(--morf-border)] text-[var(--morf-text-muted)]'
          }`}
          title="Set as active provider"
        >
          {isActive ? 'Active' : 'Use'}
        </button>
        <span className="font-medium">{provider.name}</span>
        <span className="rounded bg-[var(--morf-surface-raised)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--morf-text-muted)]">
          {provider.kind}
        </span>
      </div>

      <div className="mt-2 grid grid-cols-[64px_1fr] items-center gap-x-2 gap-y-1.5">
        <label className="text-[11px] text-[var(--morf-text-muted)]">Base URL</label>
        <input
          type="text"
          value={provider.baseUrl}
          onChange={(event) => patchProvider({ baseUrl: event.target.value })}
          className="rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 font-mono text-[11px]"
        />
        <label className="text-[11px] text-[var(--morf-text-muted)]">Model</label>
        {provider.kind === 'ollama' && ollamaModels.length > 0 ? (
          <select
            value={provider.model}
            onChange={(event) => patchProvider({ model: event.target.value })}
            className="rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 font-mono text-[11px]"
          >
            {!ollamaModels.includes(provider.model) ? (
              <option value={provider.model}>{provider.model}</option>
            ) : null}
            {ollamaModels.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
        ) : (
          <input
            type="text"
            value={provider.model}
            onChange={(event) => patchProvider({ model: event.target.value })}
            className="rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 font-mono text-[11px]"
          />
        )}
      </div>

      {provider.kind === 'ollama' ? (
        <div className="mt-1.5 flex items-center gap-2 text-[11px]">
          <button
            type="button"
            onClick={() => void loadOllamaModels(provider.baseUrl)}
            disabled={ollamaModelsLoading}
            className="flex items-center gap-1 text-[var(--morf-text-muted)] hover:text-[var(--morf-text)]"
          >
            {ollamaModelsLoading ? (
              <LoaderCircle size={11} className="animate-spin" aria-hidden />
            ) : (
              <RefreshCw size={11} aria-hidden />
            )}
            List local models
          </button>
          {ollamaError ? <span className="text-[var(--morf-danger)]">{ollamaError}</span> : null}
        </div>
      ) : null}

      <div className="mt-2 flex items-center gap-1.5">
        <KeyRound size={12} className="text-[var(--morf-text-muted)]" aria-hidden />
        <input
          type={showKey ? 'text' : 'password'}
          value={keyDraft}
          onChange={(event) => setKeyDraft(event.target.value)}
          placeholder={masked ? `Stored: ${masked}` : safeStorageAvailable ? 'Enter API key' : 'Encryption unavailable'}
          disabled={!safeStorageAvailable || provider.kind === 'ollama'}
          className="min-w-0 flex-1 rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 font-mono text-[11px] disabled:opacity-50"
          aria-label={`API key for ${provider.name}`}
        />
        <button
          type="button"
          aria-label={showKey ? 'Hide key input' : 'Show key input'}
          onClick={() => setShowKey((value) => !value)}
          className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)]"
        >
          {showKey ? <EyeOff size={12} aria-hidden /> : <Eye size={12} aria-hidden />}
        </button>
        <button
          type="button"
          disabled={!safeStorageAvailable || provider.kind === 'ollama' || keyDraft.trim().length === 0}
          onClick={async () => {
            const ok = await setApiKey(provider.id, keyDraft);
            if (ok) setKeyDraft('');
          }}
          className="rounded-md bg-[var(--morf-accent)] px-2 py-1 text-[11px] font-medium text-[var(--morf-accent-contrast)] disabled:opacity-40"
        >
          Save
        </button>
        {masked ? (
          <button
            type="button"
            aria-label={`Delete stored API key for ${provider.name}`}
            onClick={() => void deleteApiKey(provider.id)}
            className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-danger)]"
            title="Delete stored key"
          >
            <Trash2 size={12} aria-hidden />
          </button>
        ) : null}
      </div>
      {provider.kind === 'ollama' ? (
        <p className="mt-1 text-[10px] text-[var(--morf-text-muted)]">Local Ollama needs no API key.</p>
      ) : null}

      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          onClick={() => void testProvider(provider.id)}
          disabled={testingProviderId === provider.id}
          className="rounded-md border border-[var(--morf-border)] px-2 py-1 text-[11px] text-[var(--morf-text-muted)] hover:text-[var(--morf-text)] disabled:opacity-50"
        >
          {testingProviderId === provider.id ? 'Testing…' : 'Test connection'}
        </button>
        {test ? (
          <span className={test.reachable ? 'text-[var(--morf-success)]' : 'text-[var(--morf-danger)]'}>
            {test.reachable ? 'Reachable' : 'Unreachable'} · {test.latencyMs} ms — {test.message}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function SettingsDrawer(): React.JSX.Element | null {
  const open = useMorfStore((state) => state.ui.settingsOpen);
  const settings = useMorfStore((state) => state.settings);
  const setOpen = useMorfStore((state) => state.setSettingsOpen);
  const updateSettings = useMorfStore((state) => state.updateSettings);
  const pickFolder = useMorfStore((state) => state.pickFolder);
  const pushNotice = useMorfStore((state) => state.pushNotice);

  const [customDirDraft, setCustomDirDraft] = useState(settings.config?.customOutputDir ?? '');
  useEffect(() => {
    setCustomDirDraft(settings.config?.customOutputDir ?? '');
  }, [settings.config?.customOutputDir]);

  if (!open) return null;
  const config: AppConfig | null = settings.config;

  const browseCustomDir = async (): Promise<void> => {
    if (!window.morf) return;
    const result = await window.morf.shell.pickFolder();
    if (!result.ok) {
      pushNotice('error', result.error.message);
      return;
    }
    if (result.data.path) {
      setCustomDirDraft(result.data.path);
      await updateSettings({ customOutputDir: result.data.path, outputDirMode: 'custom' });
    }
  };

  return (
    <aside
      className="morf-scroll flex w-[420px] shrink-0 flex-col overflow-y-auto rounded-xl border border-[var(--morf-border)] bg-[var(--morf-surface)]"
      data-testid="settings-drawer"
    >
      <div className="flex items-center justify-between border-b border-[var(--morf-border)] px-3 py-2">
        <h2 className="text-xs font-semibold tracking-wide uppercase">Settings</h2>
        <button
          type="button"
          aria-label="Close settings"
          className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)]"
          onClick={() => setOpen(false)}
        >
          <X size={14} aria-hidden />
        </button>
      </div>

      {settings.error ? (
        <div className="px-3 py-1.5 text-[11px] text-[var(--morf-danger)]">{settings.error}</div>
      ) : null}

      {!config ? (
        <p className="p-3 text-xs text-[var(--morf-text-muted)]">Loading settings…</p>
      ) : (
        <div className="space-y-4 p-3 text-xs">
          {!settings.safeStorageAvailable ? (
            <div className="rounded-md border border-[var(--morf-warning)]/40 bg-[var(--morf-warning)]/10 p-2 text-[11px] text-[var(--morf-warning)]">
              OS-backed encryption (safeStorage) is unavailable. API keys cannot be stored on this machine
              until encryption is available.
            </div>
          ) : null}

          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold tracking-wide text-[var(--morf-text-muted)] uppercase">
              Output
            </h3>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--morf-text-muted)]">Output directory</span>
              <select
                value={config.outputDirMode}
                onChange={(event) =>
                  void updateSettings({ outputDirMode: event.target.value as 'same-dir-subfolder' | 'custom' })
                }
                className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1"
              >
                <option value="same-dir-subfolder">Next to input in a subfolder</option>
                <option value="custom">Custom directory</option>
              </select>
            </label>
            {config.outputDirMode === 'same-dir-subfolder' ? (
              <label className="block space-y-1">
                <span className="text-[11px] text-[var(--morf-text-muted)]">Subfolder name</span>
                <input
                  type="text"
                  value={config.outputSubfolder}
                  onChange={(event) => void updateSettings({ outputSubfolder: event.target.value || 'morf-output' })}
                  className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 font-mono text-[11px]"
                />
              </label>
            ) : (
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={customDirDraft}
                  onChange={(event) => setCustomDirDraft(event.target.value)}
                  onBlur={() => {
                    if (customDirDraft !== config.customOutputDir) {
                      void updateSettings({ customOutputDir: customDirDraft });
                    }
                  }}
                  placeholder="C:\path\to\output"
                  className="min-w-0 flex-1 rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 font-mono text-[11px]"
                />
                <button
                  type="button"
                  onClick={() => void browseCustomDir()}
                  className="rounded border border-[var(--morf-border)] px-2 py-1 text-[11px] text-[var(--morf-text-muted)]"
                >
                  Browse
                </button>
              </div>
            )}
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--morf-text-muted)]">Conflict policy</span>
              <select
                value={config.conflictPolicy}
                onChange={(event) =>
                  void updateSettings({ conflictPolicy: event.target.value as 'rename' | 'overwrite' | 'skip' })
                }
                className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1"
              >
                <option value="rename">Rename existing output</option>
                <option value="overwrite">Overwrite existing output</option>
                <option value="skip">Skip if output exists</option>
              </select>
            </label>
          </section>

          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold tracking-wide text-[var(--morf-text-muted)] uppercase">
              Execution
            </h3>
            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1">
                <span className="text-[11px] text-[var(--morf-text-muted)]">Concurrency (1–4)</span>
                <input
                  type="number"
                  min={1}
                  max={4}
                  value={config.concurrency}
                  onChange={(event) => {
                    const value = Math.min(4, Math.max(1, Math.round(Number(event.target.value) || 1)));
                    void updateSettings({ concurrency: value });
                  }}
                  className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] text-[var(--morf-text-muted)]">Max repair attempts</span>
                <input
                  type="number"
                  min={0}
                  max={5}
                  value={config.maxRepairAttempts}
                  onChange={(event) => {
                    const value = Math.min(5, Math.max(0, Math.round(Number(event.target.value) || 0)));
                    void updateSettings({ maxRepairAttempts: value });
                  }}
                  className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1"
                />
              </label>
            </div>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={config.autoRepair}
                onChange={(event) => void updateSettings({ autoRepair: event.target.checked })}
              />
              <span>Automatically repair failed jobs with the active provider</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={config.useHardwareAccel}
                onChange={(event) => void updateSettings({ useHardwareAccel: event.target.checked })}
              />
              <span>Allow verified hardware encoders in plans</span>
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--morf-text-muted)]">Theme</span>
              <select
                value={config.theme}
                onChange={(event) => void updateSettings({ theme: event.target.value as 'dark' | 'light' | 'system' })}
                className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1"
              >
                <option value="dark">Dark</option>
                <option value="light">Light</option>
                <option value="system">Follow system</option>
              </select>
            </label>
          </section>

          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold tracking-wide text-[var(--morf-text-muted)] uppercase">
              Binaries
            </h3>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--morf-text-muted)]">ffmpeg path (optional)</span>
              <input
                type="text"
                value={config.ffmpegPath}
                onChange={(event) => void updateSettings({ ffmpegPath: event.target.value })}
                placeholder="Leave empty to auto-detect"
                className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 font-mono text-[11px]"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--morf-text-muted)]">ffprobe path (optional)</span>
              <input
                type="text"
                value={config.ffprobePath}
                onChange={(event) => void updateSettings({ ffprobePath: event.target.value })}
                placeholder="Leave empty to auto-detect"
                className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 font-mono text-[11px]"
              />
            </label>
          </section>

          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold tracking-wide text-[var(--morf-text-muted)] uppercase">
              AI Providers
            </h3>
            <div className="space-y-2">
              {config.providers.map((provider) => (
                <ProviderCard key={provider.id} provider={provider} />
              ))}
            </div>
          </section>
        </div>
      )}
    </aside>
  );
}
