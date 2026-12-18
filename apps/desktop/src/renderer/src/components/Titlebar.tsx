import {
  Cpu,
  Layers,
  Maximize2,
  Minimize2,
  Minus,
  Moon,
  Settings,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';

import type { HardwareCapabilityReport, HardwareVendor } from '../../../shared/channels';

import { useMorfStore } from '../store/useMorfStore';
import { MorfLogo } from './MorfLogo';

const VENDOR_LABEL: Record<HardwareVendor, string> = {
  amd: 'AMD AMF',
  nvidia: 'NVIDIA NVENC',
  intel: 'Intel QSV',
  apple: 'Apple VideoToolbox',
  vaapi: 'VA-API',
};

function resolveHardwareBadge(
  hardware: HardwareCapabilityReport | null,
  ffmpegReady: boolean,
  loading: boolean,
): { label: string; ready: boolean; tooltip: string } {
  if (loading && !hardware) {
    return { label: '硬件探测中…', ready: false, tooltip: '正在探测 FFmpeg 与本机硬件编码器' };
  }
  if (!ffmpegReady) {
    return { label: 'FFmpeg 未就绪', ready: false, tooltip: '未检测到 FFmpeg，请前往设置配置路径' };
  }
  if (!hardware || hardware.workingEncoders.length === 0) {
    return {
      label: '仅软件编码',
      ready: false,
      tooltip: '未检测到可用的硬件编码器，将使用 CPU 软件编码 (libx264 / libx265)',
    };
  }
  const primaryVendor = hardware.workingEncoders[0]?.vendor;
  const vendorTitle = primaryVendor ? VENDOR_LABEL[primaryVendor] : '硬件加速';
  const encoders = hardware.workingEncoders.map((entry) => entry.encoder).join('、');
  return {
    label: `${vendorTitle} 就绪`,
    ready: true,
    tooltip: `已验证硬件编码器：${encoders}\n首选 H.264：${hardware.preferredH264Encoder}\n首选 HEVC：${hardware.preferredHevcEncoder}`,
  };
}

export function Titlebar(): React.JSX.Element {
  const setSettingsOpen = useMorfStore((state) => state.setSettingsOpen);
  const setPresetsOpen = useMorfStore((state) => state.setPresetsOpen);
  const setTheme = useMorfStore((state) => state.setTheme);
  const settingsOpen = useMorfStore((state) => state.ui.settingsOpen);
  const presetsOpen = useMorfStore((state) => state.ui.presetsOpen);
  const theme = useMorfStore((state) => state.ui.theme);
  const environment = useMorfStore((state) => state.environment);
  const config = useMorfStore((state) => state.settings.config);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.morf) return;
    let active = true;
    const syncMaximized = (): void => {
      void window.morf?.window.isMaximized().then((result) => {
        if (active && result.ok) setMaximized(result.data.maximized);
      });
    };
    syncMaximized();
    window.addEventListener('resize', syncMaximized);
    return () => {
      active = false;
      window.removeEventListener('resize', syncMaximized);
    };
  }, []);

  const isLight =
    theme === 'light' ||
    (theme === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: light)').matches);

  const ffmpegReady = Boolean(environment.binaries?.ffmpeg && environment.binaries?.ffprobe);
  const hwBadge = resolveHardwareBadge(environment.hardware, ffmpegReady, environment.loading);

  const activeProvider = config?.providers.find((entry) => entry.id === config.activeProviderId) ?? null;

  const onMinimize = (): void => {
    void window.morf?.window.minimize();
  };
  const onMaximizeToggle = async (): Promise<void> => {
    if (!window.morf) return;
    const result = await window.morf.window.maximizeToggle();
    if (result.ok) setMaximized(result.data.maximized);
  };
  const onClose = (): void => {
    void window.morf?.window.close();
  };

  return (
    <header
      className="morf-drag-region flex h-[var(--morf-titlebar-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--morf-border)] bg-[var(--morf-surface)] px-3 select-none"
      data-tauri-drag-region="deep"
      data-testid="titlebar"
    >
      {/* Left: Brand mark + title */}
      <div className="flex min-w-0 items-center gap-2.5">
        <MorfLogo size={19} />
        <div className="flex items-baseline gap-2">
          <span className="text-[13px] font-semibold tracking-tight text-[var(--morf-text)]">Morf</span>
          <span className="hidden text-[11px] text-[var(--morf-text-muted)] md:inline">
            本地智能媒体工作台
          </span>
        </div>
      </div>

      {/* Right: Status pills + controls */}
      <div className="morf-no-drag flex shrink-0 items-center gap-1.5" data-tauri-drag-region="false">
        {/* Hardware capability status pill */}
        <div
          className={`flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
            hwBadge.ready
              ? 'border-[var(--morf-success)]/30 bg-[var(--morf-success)]/10 text-[var(--morf-success)]'
              : 'border-[var(--morf-border)] bg-[var(--morf-surface-raised)] text-[var(--morf-text-muted)]'
          }`}
          title={hwBadge.tooltip}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              hwBadge.ready ? 'bg-[var(--morf-success)]' : 'bg-[var(--morf-text-muted)]'
            }`}
            aria-hidden
          />
          <Cpu size={11} className="shrink-0 opacity-85" aria-hidden />
          <span className="whitespace-nowrap">{hwBadge.label}</span>
        </div>

        {/* Active LLM model/provider pill */}
        {activeProvider ? (
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="hidden items-center gap-1.5 rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2.5 py-0.5 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:border-[var(--morf-border-strong)] hover:text-[var(--morf-text)] sm:flex"
            title={`当前 AI 模型：${activeProvider.name} (${activeProvider.model})，点击切换配置`}
          >
            <Sparkles size={11} className="shrink-0 text-[var(--morf-accent)]" aria-hidden />
            <span className="max-w-[150px] truncate font-mono text-[10.5px]">
              {activeProvider.model}
            </span>
          </button>
        ) : null}

        <span className="mx-0.5 h-3.5 w-px bg-[var(--morf-border)]" aria-hidden />

        {/* Quick Dark / Light toggle */}
        <button
          type="button"
          onClick={() => setTheme(isLight ? 'dark' : 'light')}
          aria-label={isLight ? '切换深色主题' : '切换浅色主题'}
          title={isLight ? '切换至深色工作室主题' : '切换至浅色日光主题'}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
        >
          {isLight ? <Moon size={13.5} aria-hidden /> : <Sun size={13.5} aria-hidden />}
        </button>

        {/* Presets & Settings buttons */}
        <button
          type="button"
          className={`flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
            presetsOpen
              ? 'bg-[var(--morf-accent-soft)] text-[var(--morf-accent)]'
              : 'text-[var(--morf-text-secondary)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]'
          }`}
          onClick={() => setPresetsOpen(!presetsOpen)}
          title="打开内置与自定义预设库"
        >
          <Layers size={13} aria-hidden />
          <span>预设库</span>
        </button>
        <button
          type="button"
          className={`flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
            settingsOpen
              ? 'bg-[var(--morf-accent-soft)] text-[var(--morf-accent)]'
              : 'text-[var(--morf-text-secondary)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]'
          }`}
          onClick={() => setSettingsOpen(!settingsOpen)}
          title="打开应用设置"
        >
          <Settings size={13} aria-hidden />
          <span>设置</span>
        </button>

        <span className="mx-0.5 h-3.5 w-px bg-[var(--morf-border)]" aria-hidden />

        {/* Window controls */}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label="最小化窗口"
            title="最小化"
            className="flex h-7 w-8 items-center justify-center rounded-md text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
            onClick={onMinimize}
          >
            <Minus size={14} aria-hidden />
          </button>
          <button
            type="button"
            aria-label={maximized ? '还原窗口' : '最大化窗口'}
            title={maximized ? '还原' : '最大化'}
            className="flex h-7 w-8 items-center justify-center rounded-md text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
            onClick={() => void onMaximizeToggle()}
          >
            {maximized ? <Minimize2 size={12.5} aria-hidden /> : <Maximize2 size={12.5} aria-hidden />}
          </button>
          <button
            type="button"
            aria-label="关闭窗口"
            title="关闭"
            className="flex h-7 w-8 items-center justify-center rounded-md text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-danger)] hover:text-white"
            onClick={onClose}
          >
            <X size={14.5} aria-hidden />
          </button>
        </div>
      </div>
    </header>
  );
}
