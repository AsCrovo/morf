import { X } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { useMorfStore } from '../store/useMorfStore';

const CHANNEL_TONE: Record<string, string> = {
  stdout: 'text-[var(--morf-text)]',
  stderr: 'text-[var(--morf-warning)]',
  info: 'text-[var(--morf-text-muted)]',
  error: 'text-[var(--morf-danger)]',
};

export function LogDrawer(): React.JSX.Element | null {
  const logsJobId = useMorfStore((state) => state.ui.logsJobId);
  const closeLogs = useMorfStore((state) => state.closeLogs);
  const logs = useMorfStore((state) => (state.ui.logsJobId ? state.queue.logs[state.ui.logsJobId] : undefined));
  const job = useMorfStore((state) =>
    state.ui.logsJobId ? state.queue.jobs.find((entry) => entry.id === state.ui.logsJobId) : undefined,
  );
  const showInFolder = (target: string): void => {
    void window.morf?.shell.showInFolder({ path: target });
  };
  const openPath = (target: string): void => {
    void window.morf?.shell.openPath({ path: target });
  };
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [logs?.length, logsJobId]);

  if (!logsJobId) return null;

  return (
    <aside
      className="flex w-[380px] shrink-0 flex-col rounded-xl border border-[var(--morf-border)] bg-[var(--morf-surface)]"
      data-testid="log-drawer"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--morf-border)] px-3 py-2">
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold" title={job?.job.title ?? logsJobId}>
            {job?.job.title ?? logsJobId}
          </p>
          <p className="text-[10px] text-[var(--morf-text-muted)]">Job {logsJobId}</p>
        </div>
        <button
          type="button"
          aria-label="Close logs"
          className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-text)]"
          onClick={closeLogs}
        >
          <X size={14} aria-hidden />
        </button>
      </div>

      {job?.outputPath ? (
        <div className="flex items-center gap-2 border-b border-[var(--morf-border)] px-3 py-1.5 text-[11px]">
          <button
            type="button"
            className="text-[var(--morf-accent)] hover:underline"
            onClick={() => openPath(job.outputPath as string)}
          >
            Open output
          </button>
          <button
            type="button"
            className="text-[var(--morf-text-muted)] hover:underline"
            onClick={() => showInFolder(job.outputPath as string)}
          >
            Show in folder
          </button>
        </div>
      ) : null}

      <div ref={scrollRef} className="morf-scroll min-h-0 flex-1 overflow-y-auto p-2 font-mono text-[11px] leading-relaxed">
        {!logs || logs.length === 0 ? (
          <p className="p-2 text-[var(--morf-text-muted)]">No log output captured yet.</p>
        ) : (
          logs.map((line, index) => (
            <div key={index} className={`break-all whitespace-pre-wrap ${CHANNEL_TONE[line.channel] ?? ''}`}>
              <span className="mr-1.5 text-[var(--morf-text-muted)]">
                {line.timestamp.slice(11, 19)}
              </span>
              {line.text}
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
