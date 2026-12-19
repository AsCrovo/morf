import { AlertCircle, CheckCircle2, Info, TriangleAlert, X } from 'lucide-react';
import { useEffect } from 'react';

import type { NoticeTone } from './store/useMorfStore';
import { useMorfStore } from './store/useMorfStore';
import { EnvironmentBanner } from './components/EnvironmentBanner';
import { LogDrawer } from './components/LogDrawer';
import { MediaPool } from './components/MediaPool';
import { PlanReviewCard } from './components/PlanReviewCard';
import { PresetsDrawer } from './components/PresetsDrawer';
import { PromptConsole } from './components/PromptConsole';
import { SettingsDrawer } from './components/SettingsDrawer';
import { TaskQueue } from './components/TaskQueue';
import { Titlebar } from './components/Titlebar';

const TONE_STYLES: Record<NoticeTone, string> = {
  info: 'border-[var(--morf-border-strong)] bg-[var(--morf-surface-raised)] text-[var(--morf-text)]',
  success: 'border-[var(--morf-success)]/45 bg-[var(--morf-surface-raised)] text-[var(--morf-success)]',
  warning: 'border-[var(--morf-warning)]/45 bg-[var(--morf-surface-raised)] text-[var(--morf-warning)]',
  error: 'border-[var(--morf-danger)]/45 bg-[var(--morf-surface-raised)] text-[var(--morf-danger)]',
};

function ToneIcon({ tone }: { tone: NoticeTone }): React.JSX.Element {
  switch (tone) {
    case 'success':
      return <CheckCircle2 size={14} aria-hidden />;
    case 'warning':
      return <TriangleAlert size={14} aria-hidden />;
    case 'error':
      return <AlertCircle size={14} aria-hidden />;
    default:
      return <Info size={14} aria-hidden />;
  }
}

function NoticeStack(): React.JSX.Element {
  const notices = useMorfStore((state) => state.notices);
  const dismissNotice = useMorfStore((state) => state.dismissNotice);

  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-2">
      {notices.map((notice) => (
        <div
          key={notice.id}
          role="status"
          className={`pointer-events-auto flex items-start gap-2 rounded-lg border px-3 py-2 text-xs shadow-xl backdrop-blur-sm ${
            TONE_STYLES[notice.tone]
          }`}
        >
          <span className="mt-0.5 shrink-0">
            <ToneIcon tone={notice.tone} />
          </span>
          <span className="min-w-0 flex-1 leading-relaxed break-words text-[var(--morf-text)]">
            {notice.message}
          </span>
          <button
            type="button"
            aria-label="关闭通知"
            className="shrink-0 rounded p-0.5 text-[var(--morf-text-muted)] transition-colors hover:text-[var(--morf-text)]"
            onClick={() => dismissNotice(notice.id)}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      ))}
    </div>
  );
}

export function App(): React.JSX.Element {
  const bootstrap = useMorfStore((state) => state.bootstrap);
  const logsOpen = useMorfStore((state) => state.ui.logsJobId !== null);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  return (
    <div className="flex h-full flex-col bg-[var(--morf-bg)] text-[var(--morf-text)]">
      <Titlebar />
      <EnvironmentBanner />
      <main className="flex min-h-0 flex-1 gap-3 p-3">
        {/* Left column: Media Pool */}
        <div className="flex min-h-0 w-[308px] shrink-0 flex-col lg:w-[356px]">
          <MediaPool />
        </div>

        {/* Right main stage: Prompt -> Plan Review -> Task Queue */}
        <div className="morf-scroll flex min-h-0 min-w-0 flex-1 flex-col gap-2.5 overflow-y-auto">
          <PromptConsole />
          <PlanReviewCard />
          <TaskQueue />
        </div>
      </main>

      {/* Slide-over drawers */}
      <PresetsDrawer />
      <SettingsDrawer />
      {logsOpen ? <LogDrawer /> : null}
      <NoticeStack />
    </div>
  );
}
