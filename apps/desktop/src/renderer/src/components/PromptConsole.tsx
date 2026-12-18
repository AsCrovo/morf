import { LoaderCircle, Send, Sparkles } from 'lucide-react';

import { useMorfStore } from '../store/useMorfStore';

export function PromptConsole(): React.JSX.Element {
  const userPrompt = useMorfStore((state) => state.prompt.userPrompt);
  const isPlanning = useMorfStore((state) => state.prompt.isPlanning);
  const planError = useMorfStore((state) => state.prompt.planError);
  const fileCount = useMorfStore((state) => state.media.files.length);
  const setUserPrompt = useMorfStore((state) => state.setUserPrompt);
  const generatePlan = useMorfStore((state) => state.generatePlan);

  const canSubmit = userPrompt.trim().length > 0 && fileCount > 0 && !isPlanning;

  return (
    <section
      className="flex flex-col gap-2 rounded-xl border border-[var(--morf-border)] bg-[var(--morf-surface)] p-3"
      data-testid="prompt-console"
    >
      <div className="flex items-center gap-2">
        <Sparkles size={14} className="text-[var(--morf-accent)]" aria-hidden />
        <h2 className="text-xs font-semibold tracking-wide uppercase">Prompt</h2>
        <span className="text-[11px] text-[var(--morf-text-muted)]">
          Describe the transformation; Morf plans a guarded FFmpeg command.
        </span>
      </div>
      <div className="flex items-end gap-2">
        <textarea
          value={userPrompt}
          onChange={(event) => setUserPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && canSubmit) {
              event.preventDefault();
              void generatePlan();
            }
          }}
          rows={3}
          placeholder="e.g. Convert to editing-friendly 1080p H.264 MP4 with AAC audio, or extract the audio as FLAC…"
          className="morf-scroll min-h-[72px] flex-1 resize-y rounded-lg border border-[var(--morf-border)] bg-[var(--morf-bg)] px-3 py-2 text-sm outline-none placeholder:text-[var(--morf-text-muted)] focus:border-[var(--morf-accent)]"
          aria-label="Prompt"
        />
        <button
          type="button"
          onClick={() => void generatePlan()}
          disabled={!canSubmit}
          className="flex h-10 shrink-0 items-center gap-2 rounded-lg bg-[var(--morf-accent)] px-4 text-sm font-medium text-[var(--morf-accent-contrast)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          title="Generate plan (Ctrl+Enter)"
        >
          {isPlanning ? (
            <LoaderCircle size={15} className="animate-spin" aria-hidden />
          ) : (
            <Send size={14} aria-hidden />
          )}
          {isPlanning ? 'Planning…' : 'Plan'}
        </button>
      </div>
      {planError ? (
        <div className="rounded-md border border-[var(--morf-danger)]/40 bg-[var(--morf-danger)]/10 px-2.5 py-1.5 text-xs text-[var(--morf-danger)]">
          {planError}
        </div>
      ) : null}
      {fileCount === 0 ? (
        <p className="text-[11px] text-[var(--morf-text-muted)]">
          Add media to the pool to enable planning.
        </p>
      ) : null}
    </section>
  );
}
