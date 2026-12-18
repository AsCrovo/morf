import { Ban, CheckCircle2, CircleAlert, LoaderCircle, Pause, Play, RotateCcw, ScrollText, Trash2, Wrench, XCircle } from 'lucide-react';

import type { QueueJobRecord } from '@morf/core';

import { JOB_STATE_LABEL, JOB_STATE_TONE, formatEta, formatFps, formatSpeed } from '../lib/format';
import { useMorfStore } from '../store/useMorfStore';

function StateIcon({ state }: { state: QueueJobRecord['state'] }): React.JSX.Element {
  switch (state) {
    case 'running':
    case 'verifying':
    case 'repairing':
      return <LoaderCircle size={14} className={`animate-spin ${JOB_STATE_TONE[state]}`} aria-hidden />;
    case 'succeeded':
      return <CheckCircle2 size={14} className={JOB_STATE_TONE[state]} aria-hidden />;
    case 'failed':
      return <CircleAlert size={14} className={JOB_STATE_TONE[state]} aria-hidden />;
    case 'canceled':
      return <XCircle size={14} className={JOB_STATE_TONE[state]} aria-hidden />;
    default:
      return <span className="h-3.5 w-3.5 rounded-full border border-[var(--morf-border)]" aria-hidden />;
  }
}

function JobProgress({ job }: { job: QueueJobRecord }): React.JSX.Element {
  const progress = job.progress;
  const percent = progress?.percent ?? null;
  const indeterminate = progress?.indeterminate ?? false;
  return (
    <div className="space-y-1">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--morf-surface-raised)]">
        {indeterminate ? (
          <div className="h-full w-1/3 animate-pulse rounded-full bg-[var(--morf-accent)]" />
        ) : (
          <div
            className={`h-full rounded-full transition-[width] duration-300 ${
              job.state === 'failed' ? 'bg-[var(--morf-danger)]' : 'bg-[var(--morf-accent)]'
            }`}
            style={{ width: `${percent ?? 0}%` }}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-[var(--morf-text-muted)]">
        <span>{percent !== null ? `${percent.toFixed(1)}%` : indeterminate ? 'Indeterminate' : 'Waiting'}</span>
        <span>{formatSpeed(progress?.speed ?? null)}</span>
        <span>{formatFps(progress?.fps ?? null)}</span>
        <span>ETA {formatEta(progress?.etaSec ?? null)}</span>
        {job.attempts > 1 ? <span>attempt {job.attempts}</span> : null}
        {job.repairAttempts > 0 ? <span>repairs {job.repairAttempts}</span> : null}
      </div>
    </div>
  );
}

export function TaskQueue(): React.JSX.Element {
  const jobs = useMorfStore((state) => state.queue.jobs);
  const paused = useMorfStore((state) => state.queue.paused);
  const activeCount = useMorfStore((state) => state.queue.activeCount);
  const selectedJobId = useMorfStore((state) => state.queue.selectedJobId);
  const selectJob = useMorfStore((state) => state.selectJob);
  const openLogs = useMorfStore((state) => state.openLogs);
  const cancelJob = useMorfStore((state) => state.cancelJob);
  const retryJob = useMorfStore((state) => state.retryJob);
  const repairJob = useMorfStore((state) => state.repairJob);
  const pauseQueue = useMorfStore((state) => state.pauseQueue);
  const resumeQueue = useMorfStore((state) => state.resumeQueue);
  const clearFinishedJobs = useMorfStore((state) => state.clearFinishedJobs);

  const hasJobs = jobs.length > 0;
  const hasFinished = jobs.some((job) => !['queued', 'running', 'verifying', 'repairing'].includes(job.state));
  const hasActive = jobs.some((job) => ['queued', 'running', 'verifying', 'repairing'].includes(job.state));

  return (
    <section
      className="flex min-h-0 flex-1 flex-col rounded-xl border border-[var(--morf-border)] bg-[var(--morf-surface)]"
      data-testid="task-queue"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--morf-border)] px-3 py-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold tracking-wide uppercase">Task Queue</h2>
          <span className="rounded-full bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[11px] text-[var(--morf-text-muted)]">
            {jobs.length} total · {activeCount} active
          </span>
          {paused ? (
            <span className="rounded-full bg-[var(--morf-warning)]/15 px-2 py-0.5 text-[11px] text-[var(--morf-warning)]">
              Paused
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {paused ? (
            <button
              type="button"
              onClick={() => void resumeQueue()}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-text)]"
              title="Resume queue"
            >
              <Play size={12} aria-hidden />
              Resume
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void pauseQueue()}
              disabled={!hasActive}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-text)] disabled:opacity-40"
              title="Pause queue"
            >
              <Pause size={12} aria-hidden />
              Pause
            </button>
          )}
          <button
            type="button"
            onClick={() => void cancelJob()}
            disabled={!hasActive}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-danger)] disabled:opacity-40"
            title="Cancel all active jobs"
          >
            <Ban size={12} aria-hidden />
            Cancel all
          </button>
          <button
            type="button"
            onClick={() => void clearFinishedJobs()}
            disabled={!hasFinished || hasActive}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-text)] disabled:opacity-40"
            title="Clear finished jobs"
          >
            <Trash2 size={12} aria-hidden />
            Clear finished
          </button>
        </div>
      </div>

      {!hasJobs ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--morf-text-muted)]">
          No jobs yet. Generate a plan or render a preset, then enqueue it.
        </div>
      ) : (
        <ul className="morf-scroll min-h-0 flex-1 divide-y divide-[var(--morf-border)] overflow-y-auto">
          {jobs.map((job) => {
            const selected = job.id === selectedJobId;
            const canRetry = job.state === 'failed' || job.state === 'canceled';
            const canCancel = ['queued', 'running', 'verifying', 'repairing'].includes(job.state);
            return (
              <li
                key={job.id}
                className={`cursor-pointer px-3 py-2 text-xs transition-colors ${
                  selected ? 'bg-[var(--morf-surface-raised)]' : 'hover:bg-[var(--morf-surface-raised)]/60'
                }`}
                onClick={() => selectJob(job.id)}
              >
                <div className="flex items-start gap-2">
                  <span className="mt-0.5">
                    <StateIcon state={job.state} />
                  </span>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium" title={job.job.title}>
                        {job.job.title}
                      </span>
                      <span className={`text-[11px] font-medium ${JOB_STATE_TONE[job.state]}`}>
                        {JOB_STATE_LABEL[job.state]}
                      </span>
                    </div>
                    {job.state === 'running' || job.state === 'verifying' || job.state === 'repairing' ? (
                      <JobProgress job={job} />
                    ) : null}
                    {job.error ? (
                      <p className="line-clamp-2 text-[11px] text-[var(--morf-danger)]" title={job.error}>
                        {job.error}
                      </p>
                    ) : null}
                    {job.outputPath ? (
                      <p className="truncate text-[11px] text-[var(--morf-text-muted)]" title={job.outputPath}>
                        → {job.outputPath}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-border)] hover:text-[var(--morf-text)]"
                      title="View logs"
                      onClick={(event) => {
                        event.stopPropagation();
                        openLogs(job.id);
                      }}
                    >
                      <ScrollText size={13} aria-hidden />
                    </button>
                    {canRetry ? (
                      <button
                        type="button"
                        className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-border)] hover:text-[var(--morf-text)]"
                        title="Retry job"
                        onClick={(event) => {
                          event.stopPropagation();
                          void retryJob(job.id);
                        }}
                      >
                        <RotateCcw size={13} aria-hidden />
                      </button>
                    ) : null}
                    {job.state === 'failed' ? (
                      <button
                        type="button"
                        className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-border)] hover:text-[var(--morf-warning)]"
                        title="Ask the provider for a repair proposal"
                        onClick={(event) => {
                          event.stopPropagation();
                          void repairJob(job.id);
                        }}
                      >
                        <Wrench size={13} aria-hidden />
                      </button>
                    ) : null}
                    {canCancel ? (
                      <button
                        type="button"
                        className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-border)] hover:text-[var(--morf-danger)]"
                        title="Cancel job"
                        onClick={(event) => {
                          event.stopPropagation();
                          void cancelJob(job.id);
                        }}
                      >
                        <Ban size={13} aria-hidden />
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
