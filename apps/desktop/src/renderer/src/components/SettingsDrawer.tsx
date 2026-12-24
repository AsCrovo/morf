import {
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  LoaderCircle,
  Palette,
  RefreshCw,
  Settings,
  Sliders,
  Sparkles,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { useEffect, useState } from 'react';

import type { AppConfig, ProviderConfig, ThemeMode } from '../../../shared/channels';
import { formatBytes } from '../lib/format';
import {
  OUTPUT_NAMING_LABEL,
  OUTPUT_NAMING_OPTIONS,
  previewOutputFileName,
  sanitizeOutputSuffix,
} from '../lib/naming';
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
      className={`rounded-lg border p-3 text-xs transition-colors ${
        isActive
          ? 'border-[var(--morf-accent)] bg-[var(--morf-accent-soft)]/50'
          : 'border-[var(--morf-border)] bg-[var(--morf-surface-recessed)]'
      }`}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void updateSettings({ activeProviderId: provider.id })}
          className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
            isActive
              ? 'bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)]'
              : 'border border-[var(--morf-border)] bg-[var(--morf-surface)] text-[var(--morf-text-secondary)] hover:text-[var(--morf-text)]'
          }`}
          title="设为当前启用 Provider"
        >
          {isActive ? '当前启用' : '启用'}
        </button>
        <span className="truncate font-semibold text-[var(--morf-text)]">{provider.name}</span>
        <span className="ml-auto shrink-0 rounded border border-[var(--morf-border)] bg-[var(--morf-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--morf-text-muted)]">
          {provider.kind}
        </span>
      </div>

      <div className="mt-2.5 grid grid-cols-[68px_1fr] items-center gap-x-2 gap-y-2">
        <label className="text-[11px] text-[var(--morf-text-muted)]">接口地址</label>
        <input
          type="text"
          value={provider.baseUrl}
          onChange={(event) => patchProvider({ baseUrl: event.target.value })}
          className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)]"
        />
        <label className="text-[11px] text-[var(--morf-text-muted)]">模型名称</label>
        {provider.kind === 'ollama' && ollamaModels.length > 0 ? (
          <select
            value={provider.model}
            onChange={(event) => patchProvider({ model: event.target.value })}
            className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)]"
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
            className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)]"
          />
        )}
      </div>

      {provider.kind === 'ollama' ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
          <button
            type="button"
            onClick={() => void loadOllamaModels(provider.baseUrl)}
            disabled={ollamaModelsLoading}
            className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[var(--morf-text-secondary)] transition-colors hover:text-[var(--morf-text)]"
          >
            {ollamaModelsLoading ? (
              <LoaderCircle size={11} className="animate-spin" aria-hidden />
            ) : (
              <RefreshCw size={11} aria-hidden />
            )}
            刷新 Ollama 模型
          </button>
          {ollamaError ? <span className="text-[var(--morf-danger)]">{ollamaError}</span> : null}
        </div>
      ) : null}

      <div className="mt-2.5 flex items-center gap-1.5">
        <KeyRound size={12.5} className="shrink-0 text-[var(--morf-text-muted)]" aria-hidden />
        <input
          type={showKey ? 'text' : 'password'}
          value={keyDraft}
          onChange={(event) => setKeyDraft(event.target.value)}
          placeholder={
            provider.kind === 'ollama'
              ? '本地 Ollama 无需 API Key'
              : masked
                ? `已存储：${masked}`
                : safeStorageAvailable
                  ? '输入 API Key（系统加密保存）'
                  : '当前系统不支持安全加密存储'
          }
          disabled={!safeStorageAvailable || provider.kind === 'ollama'}
          className="min-w-0 flex-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)] disabled:opacity-50"
          aria-label={`${provider.name} API Key`}
        />
        <button
          type="button"
          aria-label={showKey ? '隐藏密钥输入' : '显示密钥输入'}
          onClick={() => setShowKey((value) => !value)}
          disabled={provider.kind === 'ollama'}
          className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-hover)] disabled:opacity-40"
        >
          {showKey ? <EyeOff size={12.5} aria-hidden /> : <Eye size={12.5} aria-hidden />}
        </button>
        <button
          type="button"
          disabled={!safeStorageAvailable || provider.kind === 'ollama' || keyDraft.trim().length === 0}
          onClick={async () => {
            const ok = await setApiKey(provider.id, keyDraft);
            if (ok) setKeyDraft('');
          }}
          className="rounded-md bg-[var(--morf-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--morf-accent-contrast)] disabled:opacity-40"
        >
          保存
        </button>
        {masked ? (
          <button
            type="button"
            aria-label={`删除 ${provider.name} 已保存的 API Key`}
            onClick={() => void deleteApiKey(provider.id)}
            className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-danger)]"
            title="删除已保存密钥"
          >
            <Trash2 size={12.5} aria-hidden />
          </button>
        ) : null}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void testProvider(provider.id)}
          disabled={testingProviderId === provider.id}
          className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)] disabled:opacity-50"
        >
          {testingProviderId === provider.id ? '测试中…' : '连通测试'}
        </button>
        {test ? (
          <span
            className={`tabular-nums text-[11px] ${
              test.reachable ? 'text-[var(--morf-success)]' : 'text-[var(--morf-danger)]'
            }`}
          >
            {test.reachable ? '已连通' : '不可达'} · {test.latencyMs} ms — {test.message}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function SettingsDrawer(): React.JSX.Element | null {
  const open = useMorfStore((state) => state.ui.settingsOpen);
  const settings = useMorfStore((state) => state.settings);
  const environment = useMorfStore((state) => state.environment);
  const setOpen = useMorfStore((state) => state.setSettingsOpen);
  const updateSettings = useMorfStore((state) => state.updateSettings);
  const refreshEnvironment = useMorfStore((state) => state.refreshEnvironment);
  const pushNotice = useMorfStore((state) => state.pushNotice);
  const downloadFfmpeg = useMorfStore((state) => state.downloadFfmpeg);
  const cancelFfmpegDownload = useMorfStore((state) => state.cancelFfmpegDownload);
  const download = environment.download;

  const [customDirDraft, setCustomDirDraft] = useState(settings.config?.customOutputDir ?? '');
  useEffect(() => {
    setCustomDirDraft(settings.config?.customOutputDir ?? '');
  }, [settings.config?.customOutputDir]);

  const [suffixDraft, setSuffixDraft] = useState(settings.config?.outputCustomSuffix ?? '_morf');
  useEffect(() => {
    setSuffixDraft(settings.config?.outputCustomSuffix ?? '_morf');
  }, [settings.config?.outputCustomSuffix]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setOpen]);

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

  const { binaries, hardware, loading: envLoading } = environment;

  return (
    <div className="fixed inset-x-0 top-[var(--morf-titlebar-height)] bottom-0 z-40 flex justify-end">
      {/* Backdrop scrim */}
      <div
        className="absolute inset-0 bg-[var(--morf-scrim)] backdrop-blur-[2px]"
        onClick={() => setOpen(false)}
        aria-hidden="true"
      />

      {/* Drawer panel */}
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="应用设置"
        style={{ boxShadow: 'var(--morf-shadow-drawer)' }}
        className="relative z-10 flex h-full w-[450px] max-w-[calc(100vw-24px)] flex-col border-l border-[var(--morf-border)] bg-[var(--morf-surface)]"
        data-testid="settings-drawer"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--morf-border)] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Settings size={14} className="text-[var(--morf-accent)]" aria-hidden />
            <h2 className="text-xs font-semibold tracking-wide text-[var(--morf-text)]">应用设置</h2>
          </div>
          <button
            type="button"
            aria-label="关闭设置"
            title="关闭 (Esc)"
            className="rounded-md p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
            onClick={() => setOpen(false)}
          >
            <X size={14} aria-hidden />
          </button>
        </div>

        {settings.error ? (
          <div className="shrink-0 border-b border-[var(--morf-danger)]/30 bg-[var(--morf-danger)]/10 px-4 py-1.5 text-[11px] text-[var(--morf-danger)]">
            {settings.error}
          </div>
        ) : null}

        <div className="morf-scroll min-h-0 flex-1 overflow-y-auto p-4">
          {!config ? (
            <p className="text-xs text-[var(--morf-text-muted)]">正在加载设置…</p>
          ) : (
            <div className="space-y-5 text-xs">
              {!settings.safeStorageAvailable ? (
                <div className="rounded-lg border border-[var(--morf-warning)]/40 bg-[var(--morf-warning)]/10 p-2.5 text-[11px] text-[var(--morf-warning)]">
                  当前环境无法使用系统凭据存储（Windows Credential Manager），API Key 暂无法持久化保存。
                </div>
              ) : null}

              {/* Section 1: Theme */}
              <section className="space-y-2.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--morf-text-muted)]">
                  <Palette size={13} className="text-[var(--morf-accent)]" aria-hidden />
                  <span>外观主题</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-1">
                  {(
                    [
                      { value: 'dark', label: '深色工作室' },
                      { value: 'light', label: '浅色日光' },
                      { value: 'system', label: '跟随系统' },
                    ] as const
                  ).map((item) => {
                    const active = config.theme === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() => void updateSettings({ theme: item.value as ThemeMode })}
                        className={`rounded-md py-1.5 text-[11px] font-medium transition-colors ${
                          active
                            ? 'bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)]'
                            : 'text-[var(--morf-text-secondary)] hover:text-[var(--morf-text)]'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Section 2: Output & Concurrency */}
              <section className="space-y-2.5 border-t border-[var(--morf-border)] pt-4">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--morf-text-muted)]">
                  <Sliders size={13} className="text-[var(--morf-accent)]" aria-hidden />
                  <span>输出与并发策略</span>
                </div>

                <div className="space-y-2.5 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-3">
                  <label className="block space-y-1">
                    <span className="text-[11px] text-[var(--morf-text-muted)]">输出目录规则</span>
                    <select
                      value={config.outputDirMode}
                      onChange={(event) =>
                        void updateSettings({
                          outputDirMode: event.target.value as 'same-dir-subfolder' | 'custom',
                        })
                      }
                      className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-xs text-[var(--morf-text)]"
                    >
                      <option value="same-dir-subfolder">源文件同级目录下的子文件夹</option>
                      <option value="custom">统一输出到自定义目录</option>
                    </select>
                  </label>

                  {config.outputDirMode === 'same-dir-subfolder' ? (
                    <label className="block space-y-1">
                      <span className="text-[11px] text-[var(--morf-text-muted)]">子文件夹名称</span>
                      <input
                        type="text"
                        value={config.outputSubfolder}
                        onChange={(event) =>
                          void updateSettings({ outputSubfolder: event.target.value || 'morf-output' })
                        }
                        className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--morf-text)]"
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
                        placeholder="例如 D:\Exports\Morf"
                        className="min-w-0 flex-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--morf-text)]"
                      />
                      <button
                        type="button"
                        onClick={() => void browseCustomDir()}
                        className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-[11px] text-[var(--morf-text-secondary)] hover:text-[var(--morf-text)]"
                      >
                        <FolderOpen size={12} aria-hidden />
                        浏览
                      </button>
                    </div>
                  )}

                  <label className="block space-y-1">
                    <span className="text-[11px] text-[var(--morf-text-muted)]">默认同名冲突策略</span>
                    <select
                      value={config.conflictPolicy}
                      onChange={(event) =>
                        void updateSettings({
                          conflictPolicy: event.target.value as 'rename' | 'overwrite' | 'skip',
                        })
                      }
                      className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-xs text-[var(--morf-text)]"
                    >
                      <option value="rename">自动重命名保留旧文件</option>
                      <option value="overwrite">直接覆盖已存在文件</option>
                      <option value="skip">若目标已存在则跳过</option>
                    </select>
                  </label>

                  {/* Output naming rule */}
                  <div className="space-y-1.5 border-t border-[var(--morf-border)] pt-2.5">
                    <span className="block text-[11px] text-[var(--morf-text-muted)]">输出文件命名规则</span>
                    <div
                      className="grid grid-cols-3 gap-0.5 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] p-0.5 text-[10.5px]"
                      role="group"
                      aria-label="输出文件命名规则"
                    >
                      {OUTPUT_NAMING_OPTIONS.map((mode) => {
                        const active = config.outputNamingMode === mode;
                        return (
                          <button
                            key={mode}
                            type="button"
                            aria-pressed={active}
                            onClick={() => void updateSettings({ outputNamingMode: mode })}
                            className={`rounded px-1.5 py-1 font-medium transition-colors ${
                              active
                                ? 'bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)] shadow-xs'
                                : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
                            }`}
                          >
                            {OUTPUT_NAMING_LABEL[mode]}
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-[10.5px] leading-relaxed text-[var(--morf-text-muted)]">
                      临时片段（链条中间产物）始终保留内部临时文件名，不受此规则影响；多文件合并任务在「保留原文件名」下保留方案默认文件名。
                    </p>

                    {config.outputNamingMode === 'custom-suffix' ? (
                      <div className="space-y-1">
                        <label className="block space-y-1">
                          <span className="text-[11px] text-[var(--morf-text-muted)]">统一后缀</span>
                          <input
                            type="text"
                            value={suffixDraft}
                            onChange={(event) => setSuffixDraft(event.target.value)}
                            onBlur={() => {
                              const cleaned = sanitizeOutputSuffix(suffixDraft);
                              if (cleaned !== config.outputCustomSuffix) {
                                void updateSettings({ outputCustomSuffix: cleaned });
                              }
                              setSuffixDraft(cleaned);
                            }}
                            placeholder="_morf"
                            className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--morf-text)]"
                          />
                        </label>
                        <div className="flex items-center gap-1.5 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1 text-[10.5px]">
                          <span className="shrink-0 text-[var(--morf-text-muted)]">文件名预览</span>
                          <span className="truncate font-mono text-[var(--morf-text-secondary)]">
                            {previewOutputFileName(
                              {
                                outputFileName: 'video.mp4',
                                outputExt: 'mp4',
                                intermediate: false,
                                inputIndices: [0],
                                dependsOn: [],
                              },
                              [
                                {
                                  path: 'C:\\media\\video.mp4',
                                  fileName: 'video.mp4',
                                  ext: 'mp4',
                                  sizeBytes: 0,
                                  formatName: 'mp4',
                                  durationSec: null,
                                  bitRate: null,
                                  videoStreams: [],
                                  audioStreams: [],
                                  subtitleStreams: [],
                                },
                              ],
                              'custom-suffix',
                              suffixDraft,
                            )}
                          </span>
                        </div>
                        {suffixDraft !== sanitizeOutputSuffix(suffixDraft) ? (
                          <p className="text-[10px] font-medium text-[var(--morf-warning)]">
                            实际生效后缀：{sanitizeOutputSuffix(suffixDraft)}（已移除 Windows 非法字符 / 尾部点号）
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <label className="block space-y-1">
                      <span className="text-[11px] text-[var(--morf-text-muted)]">并发任务数 (1–4)</span>
                      <input
                        type="number"
                        min={1}
                        max={4}
                        value={config.concurrency}
                        onChange={(event) => {
                          const value = Math.min(4, Math.max(1, Math.round(Number(event.target.value) || 1)));
                          void updateSettings({ concurrency: value });
                        }}
                        className="tabular-nums w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--morf-text)]"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-[var(--morf-text-muted)]">AI 自动修复上限 (0–5)</span>
                      <input
                        type="number"
                        min={0}
                        max={5}
                        value={config.maxRepairAttempts}
                        onChange={(event) => {
                          const value = Math.min(5, Math.max(0, Math.round(Number(event.target.value) || 0)));
                          void updateSettings({ maxRepairAttempts: value });
                        }}
                        className="tabular-nums w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--morf-text)]"
                      />
                    </label>
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-[11.5px] text-[var(--morf-text-secondary)]">
                    <input
                      type="checkbox"
                      checked={config.autoRepair}
                      onChange={(event) => void updateSettings({ autoRepair: event.target.checked })}
                      className="accent-[var(--morf-accent)]"
                    />
                    <span>任务失败时自动调用当前 AI Provider 尝试修复</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-[var(--morf-text-secondary)]">
                    <input
                      type="checkbox"
                      checked={config.useHardwareAccel}
                      onChange={(event) => void updateSettings({ useHardwareAccel: event.target.checked })}
                      className="accent-[var(--morf-accent)]"
                    />
                    <span>规划方案时优先使用已验证的硬件编码器</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-[var(--morf-text-secondary)]">
                    <input
                      type="checkbox"
                      checked={config.autoClearCompleted}
                      onChange={(event) => void updateSettings({ autoClearCompleted: event.target.checked })}
                      className="accent-[var(--morf-accent)]"
                      data-testid="settings-auto-clear"
                    />
                    <span>任务完成后自动清理已完成项</span>
                  </label>
                  <p className="pl-5 text-[10px] leading-relaxed text-[var(--morf-text-muted)]">
                    仅自动清除「已完成」任务并弹出完成提示；失败、已取消、运行中与排队中的任务始终保留，便于查看日志与重试。
                  </p>
                  <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-[var(--morf-text-secondary)]">
                    <input
                      type="checkbox"
                      checked={config.autoClearMediaPoolOnComplete}
                      onChange={(event) =>
                        void updateSettings({ autoClearMediaPoolOnComplete: event.target.checked })
                      }
                      className="accent-[var(--morf-accent)]"
                      data-testid="settings-auto-clear-media-pool"
                    />
                    <span>任务完成后自动清空媒体池</span>
                  </label>
                  <p className="pl-5 text-[10px] leading-relaxed text-[var(--morf-text-muted)]">
                    队列中全部任务均成功完成后，自动清空左侧媒体池（若有失败或中止任务则保留文件便于重试）
                  </p>
                  <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-[var(--morf-text-secondary)]">
                    <input
                      type="checkbox"
                      checked={config.replaceOriginal}
                      onChange={(event) => void updateSettings({ replaceOriginal: event.target.checked })}
                      className="accent-[var(--morf-accent)]"
                      data-testid="settings-replace-original"
                    />
                    <span>处理后替换原文件（安全原子替换）</span>
                  </label>
                  <p className="pl-5 text-[10px] leading-relaxed text-[var(--morf-text-muted)]">
                    处理成功并经 FFprobe 校验通过后替换原文件；仅对单文件任务生效，多文件合并任务不替换。替换原文件优先于输出文件命名规则。
                  </p>
                </div>
              </section>

              {/* Section 3: FFmpeg & Hardware details */}
              <section className="space-y-2.5 border-t border-[var(--morf-border)] pt-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--morf-text-muted)]">
                    <Terminal size={13} className="text-[var(--morf-accent)]" aria-hidden />
                    <span>FFmpeg 路径探测与硬编明细</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshEnvironment(true)}
                    disabled={envLoading}
                    className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[11px] text-[var(--morf-text-secondary)] hover:text-[var(--morf-text)] disabled:opacity-50"
                  >
                    <RefreshCw size={11} className={envLoading ? 'animate-spin' : ''} aria-hidden />
                    重新探测
                  </button>
                </div>

                <div className="space-y-2.5 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-3">
                  {/* Managed FFmpeg download */}
                  <div className="space-y-1.5 border-b border-[var(--morf-border)] pb-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void downloadFfmpeg()}
                        disabled={download.active || envLoading}
                        className="flex items-center gap-1 rounded-md border border-[var(--morf-accent)]/45 bg-[var(--morf-accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--morf-accent)] transition-colors hover:bg-[var(--morf-accent)] hover:text-[var(--morf-accent-contrast)] disabled:opacity-50"
                        data-testid="settings-download-ffmpeg"
                      >
                        {download.active ? (
                          <LoaderCircle size={11} className="animate-spin" aria-hidden />
                        ) : (
                          <Download size={11} aria-hidden />
                        )}
                        {download.active ? '正在下载托管版 FFmpeg…' : '下载托管版 FFmpeg'}
                      </button>
                      {download.active ? (
                        <button
                          type="button"
                          onClick={() => void cancelFfmpegDownload()}
                          className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                        >
                          取消
                        </button>
                      ) : null}
                      <span className="text-[10.5px] text-[var(--morf-text-muted)]">
                        下载并校验后自动安装到应用托管目录
                      </span>
                    </div>
                    {download.active || download.progress ? (
                      <div className="space-y-1" data-testid="settings-download-progress">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--morf-surface)]">
                          {download.progress?.percent !== null &&
                          download.progress?.percent !== undefined ? (
                            <div
                              className="h-full rounded-full bg-[var(--morf-accent)] transition-[width] duration-200"
                              style={{
                                width: `${Math.min(100, Math.max(0, download.progress.percent))}%`,
                              }}
                            />
                          ) : (
                            <div className="morf-progress-indeterminate h-full w-full" />
                          )}
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--morf-text-muted)]">
                          <span className="truncate">{download.progress?.message ?? ''}</span>
                          <span className="tabular-nums shrink-0">
                            {download.progress?.percent !== null &&
                            download.progress?.percent !== undefined
                              ? `${download.progress.percent}%`
                              : formatBytes(download.progress?.receivedBytes ?? 0)}
                          </span>
                        </div>
                      </div>
                    ) : null}
                    {download.error ? (
                      <p className="text-[10.5px] text-[var(--morf-danger)]">{download.error}</p>
                    ) : null}
                  </div>

                  {/* Live binary status */}
                  <div className="space-y-1 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--morf-text-muted)]">ffmpeg 状态</span>
                      <span
                        className={`font-mono ${
                          binaries?.ffmpeg ? 'text-[var(--morf-success)]' : 'text-[var(--morf-warning)]'
                        }`}
                      >
                        {binaries?.ffmpeg ? `v${binaries.ffmpeg.version ?? '已就绪'}` : '未检测到'}
                      </span>
                    </div>
                    {binaries?.ffmpeg?.path ? (
                      <p className="truncate font-mono text-[10px] text-[var(--morf-text-muted)]" title={binaries.ffmpeg.path}>
                        {binaries.ffmpeg.path}
                      </p>
                    ) : null}
                  </div>

                  {/* Tested hardware encoders */}
                  {hardware ? (
                    <div className="space-y-1.5 border-t border-[var(--morf-border)] pt-2">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="flex items-center gap-1 text-[var(--morf-text-secondary)]">
                          <Cpu size={11.5} aria-hidden />
                          硬编能力探针
                        </span>
                        <span className="tabular-nums text-[10.5px] text-[var(--morf-text-muted)]">
                          可用 {hardware.workingEncoders.length} / {hardware.testedEncoders.length}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {(hardware.testedEncoders.length > 0
                          ? hardware.testedEncoders
                          : hardware.workingEncoders
                        ).map((enc) => (
                          <span
                            key={enc.encoder}
                            title={
                              enc.available
                                ? `已验证可用${enc.probeLatencyMs !== undefined ? ` (${enc.probeLatencyMs} ms)` : ''}`
                                : enc.error ?? '不可用'
                            }
                            className={`tabular-nums inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10.5px] ${
                              enc.available
                                ? 'border-[var(--morf-success)]/35 bg-[var(--morf-success)]/10 text-[var(--morf-success)]'
                                : 'border-[var(--morf-border)] bg-[var(--morf-surface)] text-[var(--morf-text-muted)]'
                            }`}
                          >
                            {enc.available ? (
                              <CheckCircle2 size={10} aria-hidden />
                            ) : (
                              <XCircle size={10} aria-hidden />
                            )}
                            {enc.encoder}
                            {enc.available && enc.probeLatencyMs !== undefined ? (
                              <span className="opacity-75">{enc.probeLatencyMs}ms</span>
                            ) : null}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <label className="block space-y-1 border-t border-[var(--morf-border)] pt-2">
                    <span className="text-[11px] text-[var(--morf-text-muted)]">ffmpeg 自定义路径（留空自动探测）</span>
                    <input
                      type="text"
                      value={config.ffmpegPath}
                      onChange={(event) => void updateSettings({ ffmpegPath: event.target.value })}
                      placeholder="留空则从系统 PATH 自动探测"
                      className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--morf-text)]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] text-[var(--morf-text-muted)]">ffprobe 自定义路径（留空自动探测）</span>
                    <input
                      type="text"
                      value={config.ffprobePath}
                      onChange={(event) => void updateSettings({ ffprobePath: event.target.value })}
                      placeholder="留空则从系统 PATH 自动探测"
                      className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--morf-text)]"
                    />
                  </label>
                </div>
              </section>

              {/* Section 4: AI Providers */}
              <section className="space-y-2.5 border-t border-[var(--morf-border)] pt-4">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[var(--morf-text-muted)]">
                  <Sparkles size={13} className="text-[var(--morf-accent)]" aria-hidden />
                  <span>模型 Provider 配置</span>
                </div>
                <div className="space-y-2.5">
                  {config.providers.map((provider) => (
                    <ProviderCard key={provider.id} provider={provider} />
                  ))}
                </div>
              </section>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
