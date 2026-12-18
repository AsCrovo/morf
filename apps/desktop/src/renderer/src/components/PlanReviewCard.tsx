import { Check, Pencil, Play, Trash2, X } from 'lucide-react';
import { useState } from 'react';

import type { JobSpec } from '@morf/core';

import { RISK_TONE, formatArgvPreview, parseArgvLine } from '../lib/format';
import { useMorfStore } from '../store/useMorfStore';

function JobRow({ job, index }: { job: JobSpec; index: number }): React.JSX.Element {
  const editingJobId = useMorfStore((state) => state.prompt.editingCommandJobId);
  const draftArgv = useMorfStore((state) => state.prompt.draftArgv);
  const startEditCommand = useMorfStore((state) => state.startEditCommand);
  const updateDraftArgv = useMorfStore((state) => state.updateDraftArgv);
  const cancelEditCommand = useMorfStore((state) => state.cancelEditCommand);
  const applyEditedCommand = useMorfStore((state) => state.applyEditedCommand);
  const removePlanJob = useMorfStore((state) => state.removePlanJob);

  const editing = editingJobId === job.id;
  const [expanded, setExpanded] = useState(false);
  const tone = RISK_TONE[job.riskLevel] ?? '';

  return (
    <li className="rounded-lg border border-[var(--morf-border)] bg-[var(--morf-bg)] p-2.5 text-xs">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 font-mono text-[10px] text-[var(--morf-text-muted)]">#{index}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium" title={job.outputFileName}>
              {job.title}
            </span>
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${tone}`}>{job.riskLevel}</span>
            <span className="rounded bg-[var(--morf-surface-raised)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--morf-text-muted)]">
              .{job.outputExt}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-[var(--morf-text-muted)]">{job.explanation}</p>
          <p className="mt-1 font-mono text-[11px] break-all text-[var(--morf-text-muted)]">
            → {job.outputFileName}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!editing ? (
            <button
              type="button"
              className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-text)]"
              title="Edit command"
              onClick={() => {
                startEditCommand(job.id, job.argv);
                setExpanded(true);
              }}
            >
              <Pencil size={13} aria-hidden />
            </button>
          ) : null}
          <button
            type="button"
            className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface)] hover:text-[var(--morf-danger)]"
            title="Remove job from plan"
            onClick={() => removePlanJob(job.id)}
          >
            <Trash2 size={13} aria-hidden />
          </button>
        </div>
      </div>

      <button
        type="button"
        className="mt-2 text-[11px] text-[var(--morf-text-muted)] underline-offset-2 hover:underline"
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? 'Hide command' : 'Show command'}
      </button>

      {expanded ? (
        editing ? (
          <div className="mt-2 space-y-2">
            <textarea
              value={formatArgvPreview(draftArgv)}
              onChange={(event) => updateDraftArgv(parseArgvLine(event.target.value))}
              rows={4}
              spellCheck={false}
              className="morf-scroll w-full resize-y rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] p-2 font-mono text-[11px] outline-none focus:border-[var(--morf-accent)]"
              aria-label="Edited FFmpeg arguments"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="flex items-center gap-1 rounded-md bg-[var(--morf-accent)] px-2 py-1 text-[11px] font-medium text-[var(--morf-accent-contrast)]"
                onClick={() => applyEditedCommand(job.id)}
              >
                <Check size={12} aria-hidden />
                Apply edit
              </button>
              <button
                type="button"
                className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] px-2 py-1 text-[11px] text-[var(--morf-text-muted)]"
                onClick={cancelEditCommand}
              >
                <X size={12} aria-hidden />
                Cancel
              </button>
              <span className="text-[10px] text-[var(--morf-text-muted)]">
                Placeholders {'{{INPUT_n}}'} and {'{{OUTPUT}}'} must stay intact.
              </span>
            </div>
          </div>
        ) : (
          <pre className="morf-scroll mt-2 max-h-40 overflow-auto rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all">
            {formatArgvPreview(job.argv)}
          </pre>
        )
      ) : null}
    </li>
  );
}

export function PlanReviewCard(): React.JSX.Element | null {
  const plan = useMorfStore((state) => state.prompt.activePlan);
  const isPlanning = useMorfStore((state) => state.prompt.isPlanning);
  const enqueuing = useMorfStore((state) => state.queue.enqueuing);
  const conflictPolicy = useMorfStore((state) => state.prompt.conflictPolicy);
  const setConflictPolicy = useMorfStore((state) => state.setConflictPolicy);
  const enqueuePlan = useMorfStore((state) => state.enqueuePlan);
  const clearPlan = useMorfStore((state) => state.clearPlan);

  if (isPlanning && !plan) {
    return (
      <section className="rounded-xl border border-[var(--morf-border)] bg-[var(--morf-surface)] p-4 text-xs text-[var(--morf-text-muted)]">
        Planning your request…
      </section>
    );
  }
  if (!plan) return null;

  return (
    <section
      className="flex min-h-0 flex-col rounded-xl border border-[var(--morf-border)] bg-[var(--morf-surface)]"
      data-testid="plan-review"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--morf-border)] px-3 py-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold tracking-wide uppercase">Plan Review</h2>
          <span className="rounded-full bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[11px] text-[var(--morf-text-muted)]">
            {plan.mode} · {plan.jobs.length} {plan.jobs.length === 1 ? 'job' : 'jobs'}
          </span>
        </div>
        <button
          type="button"
          className="text-[11px] text-[var(--morf-text-muted)] hover:text-[var(--morf-text)]"
          onClick={clearPlan}
        >
          Discard
        </button>
      </div>

      <div className="morf-scroll min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        <p className="text-xs text-[var(--morf-text-muted)]">{plan.summary}</p>
        {plan.usedHardwareAccel ? (
          <p className="text-[11px] text-[var(--morf-accent)]">Hardware acceleration: {plan.usedHardwareAccel}</p>
        ) : null}
        {plan.warnings.length > 0 ? (
          <ul className="space-y-1 rounded-md border border-[var(--morf-warning)]/40 bg-[var(--morf-warning)]/10 p-2 text-[11px] text-[var(--morf-warning)]">
            {plan.warnings.map((warning, index) => (
              <li key={index}>• {warning}</li>
            ))}
          </ul>
        ) : null}
        <ul className="space-y-2">
          {plan.jobs.map((job, index) => (
            <JobRow key={job.id} job={job} index={index} />
          ))}
        </ul>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--morf-border)] px-3 py-2">
        <label className="flex items-center gap-1.5 text-[11px] text-[var(--morf-text-muted)]">
          On conflict
          <select
            value={conflictPolicy ?? 'default'}
            onChange={(event) => {
              const value = event.target.value;
              setConflictPolicy(value === 'default' ? null : (value as 'rename' | 'overwrite' | 'skip'));
            }}
            className="rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-1.5 py-0.5 text-[11px]"
          >
            <option value="default">Use settings</option>
            <option value="rename">Rename</option>
            <option value="overwrite">Overwrite</option>
            <option value="skip">Skip</option>
          </select>
        </label>
        <button
          type="button"
          onClick={() => void enqueuePlan()}
          disabled={enqueuing || plan.jobs.length === 0}
          className="ml-auto flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3 py-1.5 text-xs font-medium text-[var(--morf-accent-contrast)] transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          <Play size={13} aria-hidden />
          {enqueuing ? 'Enqueuing…' : `Enqueue ${plan.jobs.length} job(s)`}
        </button>
      </div>
    </section>
  );
}
