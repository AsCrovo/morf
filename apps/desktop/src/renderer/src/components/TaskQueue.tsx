import {
  Ban,
  CheckCircle2,
  CircleAlert,
  Eraser,
  FolderOpen,
  ListChecks,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';

import type { QueueJobRecord } from '../../../shared/channels';

import {
  JOB_STATE_BADGE,
  JOB_STATE_LABEL,
  JOB_STATE_TONE,
  formatBytes,
  formatDuration,
  formatEta,
  formatFps,
  formatSizeDelta,
  formatSpeed,
} from '../lib/format';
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
      return (
        <span
          className="inline-block h-3.5 w-3.5 rounded-full border-2 border-[var(--morf-border-strong)]"
          aria-hidden
        />
      );
  }
}

function JobProgress({ job }: { job: QueueJobRecord }): React.JSX.Element {
  const progress = job.progress;
  const percent = progress?.percent ?? null;
  const indeterminate = progress?.indeterminate ?? false;
  const isRepairing = job.state === 'repairing';
  const isVerifying = job.state === 'verifying';

  return (
    <div className="space-y-1.5">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--morf-surface-recessed)]">
        {indeterminate ? (
          <div className="morf-progress-indeterminate h-full w-full rounded-full" />
        ) : (
          <div
            className={`h-full rounded-full transition-[width] duration-300 ${
              isRepairing
                ? 'bg-[var(--morf-warning)]'
                : isVerifying
                  ? 'bg-[var(--morf-cyan)]'
                  : 'bg-[var(--morf-accent)]'
            }`}
            style={{ width: `${Math.min(100, Math.max(0, percent ?? 0))}%` }}
          />
        )}
      </div>

      <div className="tabular-nums flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-[var(--morf-text-muted)]">
        <span className="font-medium text-[var(--morf-text-secondary)]">
          {isVerifying
            ? 'ffprobe 核验中…'
            : percent !== null
              ? `${percent.toFixed(1)}%`
              : indeterminate
                ? '处理中（未知总时长）'
                : '准备中…'}
        </span>
        {progress?.speed !== null && progress?.speed !== undefined ? (
          <span>速度 {formatSpeed(progress.speed)}</span>
        ) : null}
        {progress?.fps !== null && progress?.fps !== undefined ? (
          <span>{formatFps(progress.fps)}</span>
        ) : null}
        {progress?.etaSec !== null && progress?.etaSec !== undefined ? (
          <span>剩余 {formatEta(progress.etaSec)}</span>
        ) : null}
        {job.attempts > 1 ? <span>第 {job.attempts} 次尝试</span> : null}
      </div>
    </div>
  );
}

export function TaskQueue(): React.JSX.Element {
  const jobs = useMorfStore((state) => state.queue.jobs);
  const paused = useMorfStore((state) => state.queue.paused);
  const activeCount = useMorfStore((state) => state.queue.activeCount);
  const selectedJobId = useMorfStore((state) => state.queue.selectedJobId);
  const maxRepairAttempts = useMorfStore((state) => state.settings.config?.maxRepairAttempts ?? 2);
  const autoClearCompleted = useMorfStore((state) => state.settings.config?.autoClearCompleted ?? false);
  const autoClearMediaPool = useMorfStore(
    (state) => state.settings.config?.autoClearMediaPoolOnComplete ?? false,
  );
  const updateSettings = useMorfStore((state) => state.updateSettings);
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
  const activeJobs = jobs.filter((job) => ['queued', 'running', 'verifying', 'repairing'].includes(job.state));
  const hasActive = activeJobs.length > 0;
  const abortLabel = activeJobs.length <= 1 ? '中止' : '全部中止';

  const locateFile = (target: string): void => {
    void window.morf?.shell.showInFolder({ path: target });
  };

  return (
    <section
      className="morf-card flex min-h-[168px] flex-1 flex-col overflow-hidden rounded-xl"
      data-testid="task-queue"
    >
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--morf-border)] px-3 py-2">
        <div className="flex items-center gap-2">
          <ListChecks size={14} className="text-[var(--morf-accent)]" aria-hidden />
          <h2 className="text-xs font-semibold tracking-wide text-[var(--morf-text)]">任务队列</h2>
          <span className="tabular-nums rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[10.5px] text-[var(--morf-text-muted)]">
            共 {jobs.length} 项 · {activeCount} 运行中
          </span>
          {paused ? (
            <span className="rounded-full border border-[var(--morf-warning)]/35 bg-[var(--morf-warning)]/14 px-2 py-0.5 text-[10.5px] font-medium text-[var(--morf-warning)]">
              已暂停
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1">
          {paused ? (
            <button
              type="button"
              onClick={() => void resumeQueue()}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-[var(--morf-accent)] transition-colors hover:bg-[var(--morf-accent-soft)]"
              title="恢复队列处理"
            >
              <Play size={12} aria-hidden />
              <span>继续</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void pauseQueue()}
              disabled={!hasActive}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)] disabled:opacity-35"
              title="暂停队列调度"
            >
              <Pause size={12} aria-hidden />
              <span>暂停</span>
            </button>
          )}
          {hasActive ? (
            <button
              type="button"
              onClick={() => void cancelJob()}
              className="flex items-center gap-1.5 rounded-md bg-[var(--morf-danger-solid)] px-2.5 py-1 text-[11px] font-semibold text-white shadow-xs transition-colors hover:bg-[var(--morf-danger-solid-hover)]"
              title="安全中止所有进行中的任务（先发送 q 优雅退出，超时后强制结束进程树）"
              data-testid="queue-abort-all"
            >
              <Ban size={12} aria-hidden />
              <span>{abortLabel}</span>
            </button>
          ) : (
            <button
              type="button"
              disabled
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-muted)] opacity-35"
              title="当前没有运行中或排队中的任务"
            >
              <Ban size={12} aria-hidden />
              <span>全部中止</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void clearFinishedJobs()}
            disabled={!hasFinished || hasActive}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)] disabled:opacity-35"
            title="清理已结束的任务记录"
          >
            <Trash2 size={12} aria-hidden />
            <span>清理已完成</span>
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={autoClearCompleted}
            onClick={() => void updateSettings({ autoClearCompleted: !autoClearCompleted })}
            className={`flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
              autoClearCompleted
                ? 'border-[var(--morf-accent)]/40 bg-[var(--morf-accent-soft)] text-[var(--morf-accent)]'
                : 'border-transparent text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text-secondary)]'
            }`}
            title="任务完成后自动清理已完成项（仅清除「已完成」任务，失败/取消/进行中的任务保留）"
            data-testid="queue-auto-clear-toggle"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                autoClearCompleted ? 'bg-[var(--morf-accent)]' : 'bg-[var(--morf-text-muted)]/50'
              }`}
              aria-hidden
            />
            <span>完成后自动清理</span>
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={autoClearMediaPool}
            aria-label="任务完成后自动清空媒体池"
            onClick={() =>
              void updateSettings({ autoClearMediaPoolOnComplete: !autoClearMediaPool })
            }
            className={`flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors xl:px-2 ${
              autoClearMediaPool
                ? 'border-[var(--morf-accent)]/40 bg-[var(--morf-accent-soft)] text-[var(--morf-accent)]'
                : 'border-transparent text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text-secondary)]'
            }`}
            title="全部任务成功完成后自动清空左侧媒体池（失败或中止任务保留文件便于重试）"
            data-testid="queue-auto-clear-media-pool-toggle"
          >
            <Eraser size={11.5} aria-hidden />
            <span className="hidden min-[1100px]:inline">清空媒体池</span>
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                autoClearMediaPool ? 'bg-[var(--morf-accent)]' : 'bg-[var(--morf-text-muted)]/50'
              }`}
              aria-hidden
            />
          </button>
        </div>
      </div>

      {/* Body */}
      {!hasJobs ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 p-6 text-center">
          <p className="text-xs font-medium text-[var(--morf-text-secondary)]">暂无处理任务</p>
          <p className="text-[11px] text-[var(--morf-text-muted)]">
            在上方输入自然语言指令生成方案，或从右上角预设库选择模板并开始处理
          </p>
        </div>
      ) : (
        <ul className="morf-scroll min-h-0 flex-1 divide-y divide-[var(--morf-border)] overflow-y-auto">
          {jobs.map((job) => {
            const selected = job.id === selectedJobId;
            const canRetry = job.state === 'failed' || job.state === 'canceled';
            const canCancel = ['queued', 'running', 'verifying', 'repairing'].includes(job.state);
            const showProgress =
              job.state === 'running' || job.state === 'verifying' || job.state === 'repairing';

            const inputTotalBytes = job.inputSummaries.reduce((acc, item) => acc + item.sizeBytes, 0) || null;
            const sizeDelta = job.verification ? formatSizeDelta(inputTotalBytes, job.verification.sizeBytes) : null;

            return (
              <li
                key={job.id}
                className={`cursor-pointer border-l-2 px-3 py-2 text-xs transition-colors ${
                  selected
                    ? 'border-l-[var(--morf-accent)] bg-[var(--morf-accent-soft)]/35'
                    : 'border-l-transparent hover:bg-[var(--morf-surface-hover)]/60'
                }`}
                onClick={() => selectJob(job.id)}
              >
                <div className="flex items-start gap-2.5">
                  <span className="mt-0.5 shrink-0">
                    <StateIcon state={job.state} />
                  </span>

                  <div className="min-w-0 flex-1 space-y-1.5">
                    {/* Title + state badge + repair badge */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-[var(--morf-text)]" title={job.job.title}>
                        {job.job.title}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.2 text-[10.5px] font-medium ${
                          JOB_STATE_BADGE[job.state]
                        }`}
                      >
                        {JOB_STATE_LABEL[job.state]}
                      </span>
                      {job.state === 'repairing' ? (
                        <span className="tabular-nums flex items-center gap-1 rounded-full border border-[var(--morf-warning)]/40 bg-[var(--morf-warning)]/14 px-2 py-0.2 text-[10.5px] font-medium text-[var(--morf-warning)]">
                          <Sparkles size={10} aria-hidden />
                          AI 自动修复中 ({Math.max(1, job.repairAttempts)}/{maxRepairAttempts})
                        </span>
                      ) : job.repairAttempts > 0 && job.state === 'succeeded' ? (
                        <span className="tabular-nums rounded-full border border-[var(--morf-accent)]/30 bg-[var(--morf-accent-soft)] px-2 py-0.2 text-[10px] text-[var(--morf-accent)]">
                          AI 已自动修复 ({job.repairAttempts}次)
                        </span>
                      ) : null}
                    </div>

                    {showProgress ? <JobProgress job={job} /> : null}

                    {/* Post-flight ffprobe verification summary */}
                    {job.verification?.valid ? (
                      <div className="tabular-nums flex flex-wrap items-center gap-1.5 text-[10.5px]">
                        <span className="inline-flex items-center gap-1 rounded border border-[var(--morf-success)]/30 bg-[var(--morf-success)]/12 px-1.5 py-0.5 font-medium text-[var(--morf-success)]">
                          <ShieldCheck size={11} aria-hidden />
                          已核验
                        </span>
                        <span className="rounded border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-1.5 py-0.5 text-[var(--morf-text-secondary)]">
                          {inputTotalBytes ? `${formatBytes(inputTotalBytes)} → ` : ''}
                          {formatBytes(job.verification.sizeBytes)}
                          {sizeDelta ? ` (${sizeDelta})` : ''}
                        </span>
                        {job.verification.durationSec !== null ? (
                          <span className="text-[var(--morf-text-muted)]">
                            时长 {formatDuration(job.verification.durationSec)}
                          </span>
                        ) : null}
                        <span className="text-[var(--morf-text-muted)]">
                          {job.verification.videoStreams > 0 ? `${job.verification.videoStreams} 视频` : ''}
                          {job.verification.videoStreams > 0 && job.verification.audioStreams > 0 ? ' · ' : ''}
                          {job.verification.audioStreams > 0 ? `${job.verification.audioStreams} 音频` : ''}
                          {job.verification.subtitleStreams > 0 ? ` · ${job.verification.subtitleStreams} 字幕` : ''}
                        </span>
                      </div>
                    ) : null}

                    {job.error ? (
                      <p className="line-clamp-2 text-[11px] text-[var(--morf-danger)]" title={job.error}>
                        {job.error}
                      </p>
                    ) : null}

                    {job.outputPath ? (
                      <p
                        className="truncate font-mono text-[10.5px] text-[var(--morf-text-muted)]"
                        title={job.outputPath}
                      >
                        → {job.outputPath}
                      </p>
                    ) : null}
                  </div>

                  {/* Compact contextual actions */}
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                      title="查看完整 FFmpeg 日志"
                      onClick={(event) => {
                        event.stopPropagation();
                        openLogs(job.id);
                      }}
                    >
                      <ScrollText size={11.5} aria-hidden />
                      <span>日志</span>
                    </button>

                    {job.outputPath && job.state === 'succeeded' ? (
                      <button
                        type="button"
                        className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                        title="在文件管理器中定位输出文件"
                        onClick={(event) => {
                          event.stopPropagation();
                          locateFile(job.outputPath as string);
                        }}
                      >
                        <FolderOpen size={11.5} aria-hidden />
                        <span>定位文件</span>
                      </button>
                    ) : null}

                    {job.state === 'failed' ? (
                      <button
                        type="button"
                        className="flex items-center gap-1 rounded-md border border-[var(--morf-warning)]/35 bg-[var(--morf-warning)]/10 px-2 py-1 text-[11px] font-medium text-[var(--morf-warning)] transition-colors hover:bg-[var(--morf-warning)]/20"
                        title="请求 AI 诊断错误并提供修复方案"
                        onClick={(event) => {
                          event.stopPropagation();
                          void repairJob(job.id);
                        }}
                      >
                        <Wrench size={11.5} aria-hidden />
                        <span>AI 修复</span>
                      </button>
                    ) : null}

                    {canRetry ? (
                      <button
                        type="button"
                        className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                        title="重新执行任务"
                        onClick={(event) => {
                          event.stopPropagation();
                          void retryJob(job.id);
                        }}
                      >
                        <RotateCcw size={11.5} aria-hidden />
                        <span>重试</span>
                      </button>
                    ) : null}

                    {canCancel ? (
                      <button
                        type="button"
                        className="flex items-center gap-1 rounded-md border border-[var(--morf-danger)]/55 bg-[var(--morf-danger)]/14 px-2 py-1 text-[11px] font-semibold text-[var(--morf-danger)] transition-colors hover:border-[var(--morf-danger-solid)] hover:bg-[var(--morf-danger-solid)] hover:text-white"
                        title="安全中止此任务（先发送 q 优雅退出，超时后强制结束进程树）"
                        onClick={(event) => {
                          event.stopPropagation();
                          void cancelJob(job.id);
                        }}
                      >
                        <Ban size={11.5} aria-hidden />
                        <span>中止</span>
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
