import { Check, Copy, ExternalLink, FolderOpen, ScrollText, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { JOB_STATE_BADGE, JOB_STATE_LABEL } from '../lib/format';
import { useMorfStore } from '../store/useMorfStore';

const CHANNEL_TONE: Record<string, string> = {
  stdout: 'text-[var(--morf-text)]',
  stderr: 'text-[var(--morf-warning)]',
  info: 'text-[var(--morf-text-secondary)]',
  error: 'text-[var(--morf-danger)]',
};

export function LogDrawer(): React.JSX.Element | null {
  const logsJobId = useMorfStore((state) => state.ui.logsJobId);
  const closeLogs = useMorfStore((state) => state.closeLogs);
  const pushNotice = useMorfStore((state) => state.pushNotice);
  const logs = useMorfStore((state) => (state.ui.logsJobId ? state.queue.logs[state.ui.logsJobId] : undefined));
  const job = useMorfStore((state) =>
    state.ui.logsJobId ? state.queue.jobs.find((entry) => entry.id === state.ui.logsJobId) : undefined,
  );

  const [copied, setCopied] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [logs?.length, logsJobId]);

  useEffect(() => {
    if (!logsJobId) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        closeLogs();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [logsJobId, closeLogs]);

  if (!logsJobId) return null;

  const showInFolder = (target: string): void => {
    void window.morf?.shell.showInFolder({ path: target });
  };
  const openPath = (target: string): void => {
    void window.morf?.shell.openPath({ path: target });
  };

  const copyAllLogs = async (): Promise<void> => {
    if (!logs || logs.length === 0) return;
    const payload = logs.map((line) => `[${line.timestamp.slice(11, 19)}] ${line.text}`).join('\n');
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      pushNotice('warning', '无法访问系统剪贴板。');
    }
  };

  return (
    <div className="fixed inset-x-0 top-[var(--morf-titlebar-height)] bottom-0 z-40 flex justify-end">
      {/* Backdrop scrim */}
      <div
        className="absolute inset-0 bg-[var(--morf-scrim)] backdrop-blur-[2px]"
        onClick={closeLogs}
        aria-hidden="true"
      />

      {/* Drawer panel */}
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="任务日志"
        style={{ boxShadow: 'var(--morf-shadow-drawer)' }}
        className="relative z-10 flex h-full w-[440px] max-w-[calc(100vw-24px)] flex-col border-l border-[var(--morf-border)] bg-[var(--morf-surface)]"
        data-testid="log-drawer"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--morf-border)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <ScrollText size={14} className="shrink-0 text-[var(--morf-accent)]" aria-hidden />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <p className="truncate text-xs font-semibold text-[var(--morf-text)]" title={job?.job.title ?? logsJobId}>
                  {job?.job.title ?? logsJobId}
                </p>
                {job ? (
                  <span className={`shrink-0 rounded-full px-2 py-0.2 text-[10px] font-medium ${JOB_STATE_BADGE[job.state]}`}>
                    {JOB_STATE_LABEL[job.state]}
                  </span>
                ) : null}
              </div>
              <p className="font-mono text-[10px] text-[var(--morf-text-muted)]">任务 ID：{logsJobId}</p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={!logs || logs.length === 0}
              onClick={() => void copyAllLogs()}
              className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:text-[var(--morf-text)] disabled:opacity-40"
              title="复制全部日志"
            >
              {copied ? <Check size={11.5} className="text-[var(--morf-success)]" aria-hidden /> : <Copy size={11.5} aria-hidden />}
              <span>{copied ? '已复制' : '复制日志'}</span>
            </button>
            <button
              type="button"
              aria-label="关闭日志"
              title="关闭 (Esc)"
              className="rounded-md p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
              onClick={closeLogs}
            >
              <X size={14} aria-hidden />
            </button>
          </div>
        </div>

        {job?.outputPath ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-4 py-1.5 text-[11px]">
            <span className="min-w-0 truncate font-mono text-[10.5px] text-[var(--morf-text-muted)]" title={job.outputPath}>
              {job.outputPath}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                className="flex items-center gap-1 text-[var(--morf-accent)] hover:underline"
                onClick={() => openPath(job.outputPath as string)}
              >
                <ExternalLink size={11} aria-hidden />
                打开文件
              </button>
              <button
                type="button"
                className="flex items-center gap-1 text-[var(--morf-text-secondary)] hover:underline"
                onClick={() => showInFolder(job.outputPath as string)}
              >
                <FolderOpen size={11} aria-hidden />
                定位文件
              </button>
            </div>
          </div>
        ) : null}

        <div
          ref={scrollRef}
          className="morf-scroll min-h-0 flex-1 overflow-y-auto bg-[var(--morf-surface-recessed)] p-3 font-mono text-[11px] leading-relaxed"
        >
          {!logs || logs.length === 0 ? (
            <p className="p-2 text-[var(--morf-text-muted)]">暂未捕获到执行日志输出。</p>
          ) : (
            logs.map((line, index) => (
              <div key={index} className={`tabular-nums break-all whitespace-pre-wrap ${CHANNEL_TONE[line.channel] ?? ''}`}>
                <span className="mr-2 text-[var(--morf-text-muted)] select-none">
                  {line.timestamp.slice(11, 19)}
                </span>
                <span>{line.text}</span>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}
