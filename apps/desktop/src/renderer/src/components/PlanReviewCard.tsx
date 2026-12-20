import {
  AlertTriangle,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerDownRight,
  Cpu,
  LoaderCircle,
  Pencil,
  Play,
  Replace,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';

import type {
  JobSpec,
  MediaProbeSummary,
  OutputNamingMode,
  PresetTemplate,
} from '../../../shared/channels';

import { RISK_LABEL, RISK_TONE, formatArgvPreview, parseArgvLine } from '../lib/format';
import {
  OUTPUT_NAMING_LABEL,
  OUTPUT_NAMING_OPTIONS,
  planJobSourceIndices,
  previewOutputFileName,
  sanitizeOutputSuffix,
} from '../lib/naming';
import { useMorfStore } from '../store/useMorfStore';

function resolveInputNames(job: JobSpec, files: MediaProbeSummary[]): string {
  // Chained job: consumes upstream job outputs rather than original files.
  const dependsOn = job.dependsOn ?? [];
  if (job.inputIndices.length === 0 && dependsOn.length > 0) {
    return `前置任务产物（${dependsOn.length} 项）`;
  }
  const names = job.inputIndices
    .map((idx) => files[idx]?.fileName ?? `输入#${idx}`)
    .filter(Boolean);
  if (names.length === 0) {
    if (dependsOn.length > 0) return `前置任务产物（${dependsOn.length} 项）`;
    return '媒体输入';
  }
  if (names.length === 1) return names[0] as string;
  return `${names[0]} 等 ${names.length} 个文件`;
}

function resolveDependencyTitle(job: JobSpec, files: MediaProbeSummary[]): string {
  if (job.inputIndices.length === 0 && (job.dependsOn?.length ?? 0) > 0) {
    return `依赖前置任务：${(job.dependsOn ?? []).join('、')}`;
  }
  return resolveInputNames(job, files);
}

function JobRow({
  job,
  index,
  files,
  namingMode,
  customSuffix,
  replaceOriginal,
  sourceIndices,
}: {
  job: JobSpec;
  index: number;
  files: MediaProbeSummary[];
  namingMode: OutputNamingMode;
  customSuffix: string;
  replaceOriginal: boolean;
  sourceIndices: number[];
}): React.JSX.Element {
  const editingJobId = useMorfStore((state) => state.prompt.editingCommandJobId);
  const draftArgv = useMorfStore((state) => state.prompt.draftArgv);
  const startEditCommand = useMorfStore((state) => state.startEditCommand);
  const updateDraftArgv = useMorfStore((state) => state.updateDraftArgv);
  const cancelEditCommand = useMorfStore((state) => state.cancelEditCommand);
  const applyEditedCommand = useMorfStore((state) => state.applyEditedCommand);
  const removePlanJob = useMorfStore((state) => state.removePlanJob);
  const pushNotice = useMorfStore((state) => state.pushNotice);

  const editing = editingJobId === job.id;
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const tone = RISK_TONE[job.riskLevel] ?? '';
  const riskLabel = RISK_LABEL[job.riskLevel] ?? job.riskLevel;
  const inputSummary = resolveInputNames(job, files);
  const inputTitle = resolveDependencyTitle(job, files);
  const isChained = job.inputIndices.length === 0 && (job.dependsOn?.length ?? 0) > 0;
  const isIntermediate = job.intermediate === true;
  const distinctSourcePaths = new Set(
    sourceIndices
      .map((idx) => files[idx]?.path.toLowerCase())
      .filter((path): path is string => typeof path === 'string' && path.length > 0),
  );
  const singleSource =
    !isIntermediate && sourceIndices.length > 0 && distinctSourcePaths.size === 1;
  const previewName = isIntermediate
    ? job.outputFileName
    : previewOutputFileName(job, files, namingMode, customSuffix, sourceIndices);
  const replaced = replaceOriginal && singleSource;
  const replacedTarget = replaced
    ? (() => {
        const original = files[sourceIndices[0] ?? -1];
        if (!original) return '原文件';
        const origName = original.fileName;
        const dot = origName.lastIndexOf('.');
        const stem = dot > 0 ? origName.slice(0, dot) : origName;
        const origExt = dot > 0 ? origName.slice(dot + 1) : '';
        const ext = (job.outputExt || origExt).replace(/^\./, '');
        return ext.toLowerCase() === origExt.toLowerCase() ? origName : `${stem}.${ext}`;
      })()
    : null;

  const onCopyArgv = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(formatArgvPreview(job.argv));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      pushNotice('warning', '无法访问系统剪贴板，请手动展开复制命令。');
    }
  };

  return (
    <li
      className={`rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
        isIntermediate
          ? 'border-dashed border-[var(--morf-warning)]/40 bg-[var(--morf-surface-recessed)]/85'
          : isChained
            ? 'border-[var(--morf-accent)]/40 bg-[var(--morf-surface-recessed)]'
            : 'border-[var(--morf-border)] bg-[var(--morf-surface-recessed)]'
      }`}
    >
      <div className="flex items-start gap-2">
        <span className="tabular-nums mt-0.5 shrink-0 rounded bg-[var(--morf-surface-raised)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--morf-text-muted)]">
          #{index}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate font-medium text-[var(--morf-text)]" title={job.title}>
              {job.title}
            </span>
            <span className={`rounded px-1.5 py-0.2 text-[10px] font-medium ${tone}`}>{riskLabel}</span>
            {isIntermediate ? (
              <span
                className="rounded border border-[var(--morf-warning)]/45 bg-[var(--morf-warning)]/14 px-1.5 py-0.2 text-[10px] font-semibold text-[var(--morf-warning)]"
                title="临时片段：合并完成后会自动清理，避免占用磁盘空间"
              >
                临时片段
              </span>
            ) : null}
            <span className="rounded border border-[var(--morf-border)] bg-[var(--morf-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--morf-text-muted)]">
              .{job.outputExt}
            </span>
          </div>

          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-[var(--morf-text-secondary)]">
            {isChained ? (
              <span
                className="inline-flex items-center gap-1 rounded border border-[var(--morf-accent)]/30 bg-[var(--morf-accent-soft)] px-1.5 py-0.5 font-sans text-[10.5px] font-medium text-[var(--morf-accent)]"
                title={inputTitle}
              >
                <CornerDownRight size={10.5} aria-hidden />
                前置任务产物（{job.dependsOn?.length ?? 0} 项）
              </span>
            ) : (
              <span className="max-w-[240px] truncate" title={inputTitle}>
                {inputSummary}
              </span>
            )}
            <span className="text-[var(--morf-text-muted)]">→</span>
            <span
              className={`truncate ${
                isIntermediate ? 'text-[var(--morf-text-secondary)]' : 'font-semibold text-[var(--morf-accent)]'
              }`}
              title={replaced ? `替换原文件后保留原路径（按原扩展名）` : previewName}
            >
              {replaced ? (replacedTarget ?? '替换原文件') : previewName}
            </span>
            {replaced ? (
              <span
                className="rounded border border-[var(--morf-warning)]/45 bg-[var(--morf-warning)]/12 px-1.5 py-0.2 text-[10px] font-semibold text-[var(--morf-warning)]"
                title="替换原文件优先于输出命名规则与统一后缀"
              >
                替换原文件
              </span>
            ) : !isIntermediate && previewName !== job.outputFileName ? (
              <span
                className="rounded border border-[var(--morf-accent)]/30 bg-[var(--morf-accent-soft)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--morf-accent)]"
                title={`方案默认文件名：${job.outputFileName}`}
              >
                命名规则生效
              </span>
            ) : null}
          </div>

          {job.explanation ? (
            <p
              className="mt-0.5 line-clamp-1 text-[10.5px] leading-snug text-[var(--morf-text-muted)]"
              title={job.explanation}
            >
              {job.explanation}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
            onClick={() => setExpanded((value) => !value)}
            title={expanded ? '收起 FFmpeg 命令' : '展开 FFmpeg 命令'}
          >
            {expanded ? <ChevronDown size={12.5} aria-hidden /> : <ChevronRight size={12.5} aria-hidden />}
            <span className="hidden sm:inline">命令</span>
          </button>
          {!editing ? (
            <button
              type="button"
              className="rounded p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
              title="编辑参数"
              aria-label="编辑 FFmpeg 参数"
              onClick={() => {
                startEditCommand(job.id, job.argv);
                setExpanded(true);
              }}
            >
              <Pencil size={12.5} aria-hidden />
            </button>
          ) : null}
          <button
            type="button"
            className="rounded p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-danger)]"
            title="从当前方案移除该任务"
            aria-label="移除任务"
            onClick={() => removePlanJob(job.id)}
          >
            <Trash2 size={12.5} aria-hidden />
          </button>
        </div>
      </div>

      {expanded ? (
        editing ? (
          <div className="mt-2 space-y-2 border-t border-[var(--morf-border)] pt-2">
            <textarea
              value={formatArgvPreview(draftArgv)}
              onChange={(event) => updateDraftArgv(parseArgvLine(event.target.value))}
              rows={3}
              spellCheck={false}
              className="morf-scroll w-full resize-y rounded-md border border-[var(--morf-border-strong)] bg-[var(--morf-surface)] p-2 font-mono text-[11px] text-[var(--morf-text)] outline-none focus:border-[var(--morf-accent)]"
              aria-label="编辑 FFmpeg 参数"
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="flex items-center gap-1 rounded-md bg-[var(--morf-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--morf-accent-contrast)] hover:bg-[var(--morf-accent-hover)]"
                onClick={() => applyEditedCommand(job.id)}
              >
                <Check size={12} aria-hidden />
                应用修改
              </button>
              <button
                type="button"
                className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] px-2.5 py-1 text-[11px] text-[var(--morf-text-muted)] hover:text-[var(--morf-text)]"
                onClick={cancelEditCommand}
              >
                <X size={12} aria-hidden />
                取消
              </button>
              <span className="text-[10.5px] text-[var(--morf-text-muted)]">
                请保留 {'{{INPUT_n}}'} 与 {'{{OUTPUT}}'} 占位符完整
              </span>
            </div>
          </div>
        ) : (
          <div className="relative mt-2 border-t border-[var(--morf-border)] pt-2">
            <pre className="morf-scroll max-h-36 overflow-auto rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] p-2 pr-14 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-[var(--morf-text-secondary)]">
              ffmpeg {formatArgvPreview(job.argv)}
            </pre>
            <button
              type="button"
              onClick={() => void onCopyArgv()}
              className="absolute top-3.5 right-1.5 flex items-center gap-1 rounded border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-1.5 py-0.5 text-[10px] text-[var(--morf-text-secondary)] transition-colors hover:text-[var(--morf-text)]"
              title="复制命令参数"
            >
              {copied ? <Check size={10.5} className="text-[var(--morf-success)]" aria-hidden /> : <Copy size={10.5} aria-hidden />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </div>
        )
      ) : null}
    </li>
  );
}

export function PlanReviewCard(): React.JSX.Element | null {
  const plan = useMorfStore((state) => state.prompt.activePlan);
  const isPlanning = useMorfStore((state) => state.prompt.isPlanning);
  const files = useMorfStore((state) => state.media.files);
  const enqueuing = useMorfStore((state) => state.queue.enqueuing);
  const conflictPolicy = useMorfStore((state) => state.prompt.conflictPolicy);
  const setConflictPolicy = useMorfStore((state) => state.setConflictPolicy);
  const enqueuePlan = useMorfStore((state) => state.enqueuePlan);
  const clearPlan = useMorfStore((state) => state.clearPlan);
  const openPresetEditor = useMorfStore((state) => state.openPresetEditor);
  const config = useMorfStore((state) => state.settings.config);
  const updateSettings = useMorfStore((state) => state.updateSettings);
  const [suffixDraft, setSuffixDraft] = useState<string>(config?.outputCustomSuffix ?? '_morf');
  useEffect(() => {
    setSuffixDraft(config?.outputCustomSuffix ?? '_morf');
  }, [config?.outputCustomSuffix]);

  if (isPlanning && !plan) {
    return (
      <section className="morf-card flex shrink-0 items-center gap-2.5 rounded-xl px-3.5 py-3 text-xs text-[var(--morf-text-secondary)]">
        <LoaderCircle size={15} className="animate-spin text-[var(--morf-accent)]" aria-hidden />
        <span>正在结合媒体元数据与硬件能力规划安全的 FFmpeg 执行方案…</span>
      </section>
    );
  }
  if (!plan) return null;

  const firstJob = plan.jobs[0];
  // Prefer the final (non-intermediate) job when saving a preset.
  const presetSourceJob = plan.jobs.find((job) => !job.intermediate) ?? firstJob;
  const namingMode = config?.outputNamingMode ?? 'preset-default';
  const customSuffix = config?.outputCustomSuffix ?? '_morf';
  const replaceOriginal = config?.replaceOriginal ?? false;
  const sourceIndexMap = planJobSourceIndices(plan.jobs);
  const singleSourceFinalJob = plan.jobs.some(
    (job) => {
      if (job.intermediate) return false;
      const indices = sourceIndexMap[job.id] ?? [];
      const distinct = new Set(
        indices
          .map((idx) => files[idx]?.path.toLowerCase())
          .filter((path): path is string => typeof path === 'string' && path.length > 0),
      );
      return indices.length > 0 && distinct.size === 1;
    },
  );

  const onOpenSavePresetEditor = (): void => {
    if (!presetSourceJob) return;
    const template: PresetTemplate = {
      version: 'morf-preset-v1',
      id: `custom-${Date.now().toString(36)}`,
      name: presetSourceJob.title || '自定义预设',
      description: plan.summary || presetSourceJob.explanation || presetSourceJob.title,
      category: 'custom',
      mode: plan.mode,
      outputExt: presetSourceJob.outputExt,
      outputSuffix: '_custom',
      argvTemplate:
        presetSourceJob.argv.length > 0
          ? presetSourceJob.argv
          : ['-i', '{{INPUT_0}}', '-c', 'copy', '{{OUTPUT}}'],
      parameters: [],
      kind: 'command',
    };
    openPresetEditor('create', template);
  };

  return (
    <section
      className="morf-card flex min-h-0 max-h-[46%] shrink-0 flex-col overflow-hidden rounded-xl"
      data-testid="plan-review"
    >
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--morf-border)] px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck size={14} className="text-[var(--morf-accent)]" aria-hidden />
          <h2 className="text-xs font-semibold tracking-wide text-[var(--morf-text)]">方案核验</h2>
          <span className="rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--morf-text-secondary)]">
            {plan.mode === 'merge_all' ? '合并输出' : '逐文件处理'}
          </span>
          <span className="tabular-nums rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[10.5px] text-[var(--morf-text-muted)]">
            {plan.jobs.length} 个任务
          </span>
          {plan.usedHardwareAccel ? (
            <span className="flex items-center gap-1 rounded-full border border-[var(--morf-success)]/30 bg-[var(--morf-success)]/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--morf-success)]">
              <Cpu size={10.5} aria-hidden />
              {plan.usedHardwareAccel}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="rounded px-2 py-0.5 text-[11px] text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
          onClick={clearPlan}
        >
          放弃方案
        </button>
      </div>

      {/* Body */}
      <div className="morf-scroll min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
        <p className="line-clamp-1 text-[11.5px] leading-snug text-[var(--morf-text-secondary)]" title={plan.summary}>
          {plan.summary}
        </p>

        {plan.warnings.length > 0 ? (
          <div className="flex items-start gap-2 rounded-lg border border-[var(--morf-warning)]/35 bg-[var(--morf-warning)]/10 px-2.5 py-2 text-[11px] text-[var(--morf-warning)]">
            <AlertTriangle size={13.5} className="mt-0.5 shrink-0" aria-hidden />
            <ul className="space-y-0.5">
              {plan.warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <ul className="space-y-1">
          {plan.jobs.map((job, index) => (
            <JobRow
              key={job.id}
              job={job}
              index={index}
              files={files}
              namingMode={namingMode}
              customSuffix={customSuffix}
              replaceOriginal={replaceOriginal}
              sourceIndices={sourceIndexMap[job.id] ?? job.inputIndices}
            />
          ))}
        </ul>
      </div>

      {/* Save preset inline strip replaced by PresetsDrawer editor */}

      {/* Footer */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-3 py-1.5">
        <label className="flex items-center gap-1.5 text-[11px] text-[var(--morf-text-muted)]">
          <span>同名冲突</span>
          <select
            value={conflictPolicy ?? 'default'}
            onChange={(event) => {
              const value = event.target.value;
              setConflictPolicy(value === 'default' ? null : (value as 'rename' | 'overwrite' | 'skip'));
            }}
            className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text)]"
          >
            <option value="default">跟随全局设置</option>
            <option value="rename">自动重命名</option>
            <option value="overwrite">覆盖原文件</option>
            <option value="skip">跳过已存在</option>
          </select>
        </label>

        <label className="flex items-center gap-1.5 text-[11px] text-[var(--morf-text-muted)]">
          <span>命名</span>
          <select
            value={namingMode}
            onChange={(event) =>
              void updateSettings({ outputNamingMode: event.target.value as OutputNamingMode })
            }
            className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text)]"
            data-testid="plan-naming-mode"
          >
            {OUTPUT_NAMING_OPTIONS.map((mode) => (
              <option key={mode} value={mode}>
                {OUTPUT_NAMING_LABEL[mode]}
              </option>
            ))}
          </select>
        </label>

        {namingMode === 'custom-suffix' ? (
          <label className="flex items-center gap-1.5 text-[11px] text-[var(--morf-text-muted)]">
            <span>后缀</span>
            <input
              type="text"
              value={suffixDraft}
              onChange={(event) => setSuffixDraft(event.target.value)}
              onBlur={() => {
                const cleaned = sanitizeOutputSuffix(suffixDraft);
                if (cleaned !== config?.outputCustomSuffix) {
                  void updateSettings({ outputCustomSuffix: cleaned });
                }
                setSuffixDraft(cleaned);
              }}
              placeholder="_morf"
              aria-label="统一输出后缀"
              className="w-24 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)]"
              data-testid="plan-custom-suffix"
            />
          </label>
        ) : null}

        <button
          type="button"
          role="switch"
          aria-checked={replaceOriginal}
          onClick={() => void updateSettings({ replaceOriginal: !replaceOriginal })}
          className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
            replaceOriginal
              ? 'border-[var(--morf-warning)]/50 bg-[var(--morf-warning)]/12 text-[var(--morf-warning)]'
              : 'border-[var(--morf-border)] bg-[var(--morf-surface)] text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
          }`}
          title="处理成功并经 FFprobe 校验通过后替换原文件；仅对单文件任务生效，多文件合并任务不替换"
          data-testid="plan-replace-original"
        >
          <Replace size={11} aria-hidden />
          <span>替换原文件</span>
        </button>

        <div className="ml-auto flex items-center gap-2">
          {presetSourceJob ? (
            <button
              type="button"
              onClick={onOpenSavePresetEditor}
              className="flex items-center gap-1.5 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
              title="在预设库编辑器中预填该方案命令并保存为自定义预设"
              data-testid="plan-save-preset"
            >
              <BookmarkPlus size={13} aria-hidden />
              <span>存为预设</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => void enqueuePlan()}
            disabled={enqueuing || plan.jobs.length === 0}
            className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3.5 py-1.5 text-xs font-semibold text-[var(--morf-accent-contrast)] transition-colors hover:bg-[var(--morf-accent-hover)] disabled:opacity-40"
          >
            <Play size={12.5} aria-hidden />
            <span>{enqueuing ? '加入队列中…' : `开始处理 (${plan.jobs.length})`}</span>
          </button>
        </div>
      </div>

      {replaceOriginal ? (
        <div
          className="flex shrink-0 items-start gap-1.5 border-t border-[var(--morf-warning)]/30 bg-[var(--morf-warning)]/8 px-3 py-1.5 text-[10.5px] leading-relaxed text-[var(--morf-warning)]"
          data-testid="plan-replace-original-hint"
        >
          <ShieldCheck size={12} className="mt-0.5 shrink-0" aria-hidden />
          <span>
            处理成功并经 FFprobe 校验通过后替换原文件；仅对单文件任务生效，多文件合并任务不替换。替换原文件优先于输出文件命名规则与统一后缀。
            {!singleSourceFinalJob && plan.mode === 'merge_all'
              ? ' 当前方案为多文件合并，将保持常规输出。'
              : ''}
          </span>
        </div>
      ) : null}
    </section>
  );
}
