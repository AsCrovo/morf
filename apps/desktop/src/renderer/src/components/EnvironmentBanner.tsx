import { AlertTriangle, CheckCircle2, Cpu, RefreshCw, Terminal } from 'lucide-react';

import type { HardwareCapabilityReport } from '@morf/core';

import { useMorfStore } from '../store/useMorfStore';

function hardwareSummary(hardware: HardwareCapabilityReport | null): string {
  if (!hardware) return 'Hardware acceleration unavailable';
  const working = hardware.workingEncoders;
  if (working.length === 0) return 'Software encoding only (no verified hardware encoders)';
  return `HW: ${working.map((encoder) => encoder.encoder).join(', ')}`;
}

export function EnvironmentBanner(): React.JSX.Element {
  const environment = useMorfStore((state) => state.environment);
  const refreshEnvironment = useMorfStore((state) => state.refreshEnvironment);

  const { binaries, hardware, loading, error } = environment;
  const ffmpegOk = Boolean(binaries?.ffmpeg);
  const ffprobeOk = Boolean(binaries?.ffprobe);
  const allOk = ffmpegOk && ffprobeOk;

  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--morf-border)] bg-[var(--morf-surface)] px-4 py-2 text-xs"
      data-testid="environment-banner"
    >
      <div className="flex items-center gap-1.5">
        {allOk ? (
          <CheckCircle2 size={14} className="text-[var(--morf-success)]" aria-hidden />
        ) : (
          <AlertTriangle size={14} className="text-[var(--morf-warning)]" aria-hidden />
        )}
        <span
          className={allOk ? 'font-medium' : 'font-medium text-[var(--morf-warning)]'}
          title={binaries?.ffmpeg?.path ? `ffmpeg: ${binaries.ffmpeg.path}` : undefined}
        >
          {loading
            ? 'Detecting environment…'
            : allOk
              ? `FFmpeg ${binaries?.ffmpeg?.version ?? 'detected'}`
              : 'FFmpeg / ffprobe not found'}
        </span>
        {ffmpegOk && !ffprobeOk ? (
          <span className="text-[var(--morf-text-muted)]">(ffprobe missing)</span>
        ) : null}
        {!ffmpegOk && ffprobeOk ? (
          <span className="text-[var(--morf-text-muted)]">(ffmpeg missing)</span>
        ) : null}
      </div>

      <div className="flex items-center gap-1.5 text-[var(--morf-text-muted)]">
        {hardware && hardware.workingEncoders.length > 0 ? (
          <Cpu size={13} className="text-[var(--morf-success)]" aria-hidden />
        ) : (
          <Terminal size={13} aria-hidden />
        )}
        <span title={hardware ? `Preferred H.264: ${hardware.preferredH264Encoder}` : undefined}>
          {hardwareSummary(hardware)}
        </span>
      </div>

      {error ? (
        <span className="text-[var(--morf-danger)]">{error}</span>
      ) : null}

      <div className="ml-auto flex items-center gap-2">
        <button
          type="button"
          onClick={() => void refreshEnvironment(true)}
          disabled={loading}
          className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] px-2 py-0.5 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-raised)] disabled:opacity-50"
          title="Re-detect FFmpeg and hardware encoders"
        >
          <RefreshCw size={11} className={loading ? 'animate-spin' : ''} aria-hidden />
          Refresh
        </button>
      </div>
    </div>
  );
}
