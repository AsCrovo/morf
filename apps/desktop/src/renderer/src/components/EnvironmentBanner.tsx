import { AlertTriangle, Download, KeyRound, RefreshCw, Settings, X } from 'lucide-react';
import { useState } from 'react';

import { formatBytes } from '../lib/format';
import { useMorfStore } from '../store/useMorfStore';

export function EnvironmentBanner(): React.JSX.Element | null {
  const environment = useMorfStore((state) => state.environment);
  const config = useMorfStore((state) => state.settings.config);
  const apiKeys = useMorfStore((state) => state.settings.apiKeys);
  const settingsLoaded = useMorfStore((state) => state.settings.loaded);
  const refreshEnvironment = useMorfStore((state) => state.refreshEnvironment);
  const downloadFfmpeg = useMorfStore((state) => state.downloadFfmpeg);
  const cancelFfmpegDownload = useMorfStore((state) => state.cancelFfmpegDownload);
  const setSettingsOpen = useMorfStore((state) => state.setSettingsOpen);
  const [dismissedKeyNotice, setDismissedKeyNotice] = useState(false);

  const { binaries, loading, error, download } = environment;
  const hasDetected = environment.lastDetectedAt !== null;
  const ffmpegOk = Boolean(binaries?.ffmpeg);
  const ffprobeOk = Boolean(binaries?.ffprobe);
  const binariesMissing = hasDetected && (!ffmpegOk || !ffprobeOk);

  const activeProvider = config?.providers.find((entry) => entry.id === config.activeProviderId) ?? null;
  const needsApiKey =
    settingsLoaded &&
    activeProvider !== null &&
    activeProvider.kind !== 'ollama' &&
    !apiKeys[activeProvider.id];

  const showApiKeyOnlyNotice = !binariesMissing && !error && needsApiKey && !dismissedKeyNotice;

  if (!binariesMissing && !error && !showApiKeyOnlyNotice) {
    return null;
  }

  return (
    <div
      className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3.5 py-1.5 text-xs ${
        binariesMissing || error
          ? 'border-[var(--morf-warning)]/30 bg-[var(--morf-warning)]/8 text-[var(--morf-text)]'
          : 'border-[var(--morf-border)] bg-[var(--morf-surface-raised)] text-[var(--morf-text-secondary)]'
      }`}
      data-testid="environment-banner"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {binariesMissing || error ? (
          <AlertTriangle size={14} className="shrink-0 text-[var(--morf-warning)]" aria-hidden />
        ) : (
          <KeyRound size={13.5} className="shrink-0 text-[var(--morf-accent)]" aria-hidden />
        )}

        {binariesMissing ? (
          <span className="truncate">
            <strong className="font-medium text-[var(--morf-warning)]">
              {!ffmpegOk && !ffprobeOk
                ? '未检测到 FFmpeg 与 ffprobe'
                : !ffmpegOk
                  ? '未检测到 ffmpeg 可执行文件'
                  : '未检测到 ffprobe 可执行文件'}
            </strong>
            <span className="ml-2 text-[var(--morf-text-muted)]">
              请将其加入系统 PATH 或在设置中手动指定路径，内置预设依赖 FFmpeg 本地运行。
            </span>
          </span>
        ) : error ? (
          <span className="truncate text-[var(--morf-danger)]">环境探测失败：{error}</span>
        ) : (
          <span className="truncate">
            <span className="font-medium text-[var(--morf-text)]">
              当前 AI Provider（{activeProvider?.name}）尚未配置 API Key
            </span>
            <span className="ml-2 text-[var(--morf-text-muted)]">
              内置预设可离线直接使用，无需 API Key；如需自然语言智能规划请配置密钥或切换本地 Ollama。
            </span>
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {binariesMissing && !download.active ? (
          <button
            type="button"
            onClick={() => void downloadFfmpeg()}
            disabled={download.active}
            className="flex items-center gap-1 rounded-md border border-[var(--morf-accent)]/45 bg-[var(--morf-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--morf-accent)] transition-colors hover:bg-[var(--morf-accent)] hover:text-[var(--morf-accent-contrast)] disabled:opacity-50"
            data-testid="env-download-ffmpeg"
          >
            <Download size={11} aria-hidden />
            一键下载 FFmpeg
          </button>
        ) : null}

        {download.active ? (
          <div className="flex items-center gap-1.5" data-testid="env-download-progress">
            <div className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--morf-surface-recessed)]">
              {download.progress?.percent !== null && download.progress?.percent !== undefined ? (
                <div
                  className="h-full rounded-full bg-[var(--morf-accent)] transition-[width] duration-200"
                  style={{ width: `${Math.min(100, Math.max(0, download.progress.percent))}%` }}
                />
              ) : (
                <div className="morf-progress-indeterminate h-full w-full" />
              )}
            </div>
            <span className="tabular-nums text-[10.5px] text-[var(--morf-text-muted)]">
              {download.progress?.percent !== null && download.progress?.percent !== undefined
                ? `${download.progress.percent}%`
                : formatBytes(download.progress?.receivedBytes ?? 0)}
            </span>
            <button
              type="button"
              onClick={() => void cancelFfmpegDownload()}
              className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-0.5 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
            >
              取消下载
            </button>
          </div>
        ) : null}

        {!download.active && download.error ? (
          <span
            className="max-w-[180px] truncate text-[10.5px] text-[var(--morf-danger)]"
            title={download.error}
          >
            {download.error}
          </span>
        ) : null}

        {binariesMissing || error ? (
          <button
            type="button"
            onClick={() => void refreshEnvironment(true)}
            disabled={loading}
            className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-0.5 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] disabled:opacity-50"
          >
            <RefreshCw size={11} className={loading ? 'animate-spin' : ''} aria-hidden />
            重新探测
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="flex items-center gap-1 rounded-md bg-[var(--morf-accent)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--morf-accent-contrast)] transition-colors hover:bg-[var(--morf-accent-hover)]"
        >
          <Settings size={11} aria-hidden />
          前往设置
        </button>

        {showApiKeyOnlyNotice ? (
          <button
            type="button"
            aria-label="收起提示"
            onClick={() => setDismissedKeyNotice(true)}
            className="rounded p-0.5 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
          >
            <X size={13} aria-hidden />
          </button>
        ) : null}
      </div>
    </div>
  );
}
