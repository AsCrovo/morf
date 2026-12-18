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
  info: 'border-[var(--morf-border)] bg-[var(--morf-surface)] text-[var(--morf-text)]',
  success: 'border-[var(--morf-success)]/50 bg-[var(--morf-success)]/10 text-[var(--morf-success)]',
  warning: 'border-[var(--morf-warning)]/50 bg-[var(--morf-warning)]/10 text-[var(--morf-warning)]',
  error: 'border-[var(--morf-danger)]/50 bg-[var(--morf-danger)]/10 text-[var(--morf-danger)]',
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
          className={`pointer-events-auto flex items-start gap-2 rounded-lg border px-3 py-2 text-xs shadow-lg ${
            TONE_STYLES[notice.tone]
          }`}
        >
          <span className="mt-0.5 shrink-0">
            <ToneIcon tone={notice.tone} />
          </span>
          <span className="min-w-0 flex-1 break-words">{notice.message}</span>
          <button
            type="button"
            aria-label="Dismiss notification"
            className="shrink-0 rounded p-0.5 opacity-70 hover:opacity-100"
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
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
          <PromptConsole />
          <div className="flex min-h-0 flex-1 gap-3">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
              <MediaPool />
              <PlanReviewCard />
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <TaskQueue />
            </div>
          </div>
        </div>
        <PresetsDrawer />
        <SettingsDrawer />
        {logsOpen ? <LogDrawer /> : null}
      </main>
      <NoticeStack />
    </div>
  );
}
