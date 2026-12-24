import {
  Check,
  Download,
  FileText,
  Layers,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import type {
  PlanMode,
  PresetKind,
  PresetParameter,
  PresetParameterType,
  PresetTemplate,
} from '../../../shared/channels';

import {
  PRESET_CATEGORY_LABEL,
  formatArgvPreview,
  parseArgvLine,
  renderPromptTemplate,
} from '../lib/format';
import {
  defaultTimeRangeSegment,
  parseTimeRangeModeParam,
  parseTimeRangesParam,
  type TimeRangeMode,
} from '../lib/time-range';
import { useMorfStore } from '../store/useMorfStore';
import { TimeRangeBuilder } from './TimeRangeBuilder';

interface ParameterDraft {
  key: string;
  label: string;
  type: PresetParameterType;
  defaultValue: string;
  optionsText: string;
}

interface EditorDraft {
  id: string;
  name: string;
  description: string;
  category: string;
  kind: PresetKind;
  mode: PlanMode;
  outputExt: string;
  outputSuffix: string;
  promptTemplate: string;
  argvText: string;
  parameters: ParameterDraft[];
}

const PARAM_TYPE_LABEL: Record<PresetParameterType, string> = {
  string: '文本',
  number: '数字',
  select: '下拉',
};

const EDITOR_CATEGORIES = [
  'custom',
  'transcode',
  'compress',
  'trim',
  'audio',
  'subtitles',
  'gif',
  'image',
  'speed',
  'concat',
];

function defaultEditorDraft(): EditorDraft {
  return {
    id: `custom-${Date.now().toString(36)}`,
    name: '',
    description: '',
    category: 'custom',
    kind: 'prompt',
    mode: 'per_file',
    outputExt: 'mp4',
    outputSuffix: '_custom',
    promptTemplate: '',
    argvText: '-i {{INPUT_0}} -c copy {{OUTPUT}}',
    parameters: [],
  };
}

function editorDraftFromPreset(preset: PresetTemplate): EditorDraft {
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    category: preset.category || 'custom',
    kind: preset.kind ?? 'command',
    mode: preset.mode,
    outputExt: preset.outputExt,
    outputSuffix: preset.outputSuffix ?? '',
    promptTemplate: preset.promptTemplate ?? '',
    argvText: formatArgvPreview(preset.argvTemplate),
    parameters: preset.parameters.map((parameter) => ({
      key: parameter.key,
      label: parameter.label,
      type: parameter.type,
      defaultValue:
        typeof parameter.defaultValue === 'number'
          ? String(parameter.defaultValue)
          : String(parameter.defaultValue ?? ''),
      optionsText: (parameter.options ?? []).join(', '),
    })),
  };
}

function presetFromEditorDraft(draft: EditorDraft): PresetTemplate {
  const parameters: PresetParameter[] = draft.parameters
    .filter((parameter) => parameter.key.trim().length > 0)
    .map((parameter) => {
      const base: PresetParameter = {
        key: parameter.key.trim(),
        label: parameter.label.trim() || parameter.key.trim(),
        type: parameter.type,
        defaultValue:
          parameter.type === 'number'
            ? Number.isFinite(Number(parameter.defaultValue))
              ? Number(parameter.defaultValue)
              : 0
            : parameter.defaultValue,
      };
      if (parameter.type === 'select') {
        const options = parameter.optionsText
          .split(/[,，]/)
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        if (options.length > 0) base.options = options;
      }
      return base;
    });

  const template: PresetTemplate = {
    version: 'morf-preset-v1',
    id: draft.id.trim(),
    name: draft.name.trim(),
    description: draft.description.trim(),
    category: draft.category.trim() || 'custom',
    mode: draft.mode,
    outputExt: draft.kind === 'prompt' ? '' : draft.outputExt.trim().replace(/^\./, ''),
    argvTemplate: draft.kind === 'prompt' ? [] : parseArgvLine(draft.argvText),
    parameters,
    kind: draft.kind,
  };
  if (draft.outputSuffix.trim().length > 0) {
    template.outputSuffix = draft.outputSuffix.trim();
  }
  if (draft.kind === 'prompt') {
    template.promptTemplate = draft.promptTemplate;
  } else if (draft.promptTemplate.trim().length > 0) {
    template.promptTemplate = draft.promptTemplate;
  }
  return template;
}

export function PresetsDrawer(): React.JSX.Element | null {
  const open = useMorfStore((state) => state.ui.presetsOpen);
  const presets = useMorfStore((state) => state.presets.presets);
  const builtinIds = useMorfStore((state) => state.presets.builtinIds);
  const selectedPresetId = useMorfStore((state) => state.presets.selectedPresetId);
  const paramValues = useMorfStore((state) => state.presets.paramValues);
  const loading = useMorfStore((state) => state.presets.loading);
  const error = useMorfStore((state) => state.presets.error);
  const editorMode = useMorfStore((state) => state.presets.editorMode);
  const editorStoreDraft = useMorfStore((state) => state.presets.editorDraft);
  const mediaFiles = useMorfStore((state) => state.media.files);
  const setOpen = useMorfStore((state) => state.setPresetsOpen);
  const selectPreset = useMorfStore((state) => state.selectPreset);
  const setPresetParam = useMorfStore((state) => state.setPresetParam);
  const resetPresetParams = useMorfStore((state) => state.resetPresetParams);
  const renderSelectedPreset = useMorfStore((state) => state.renderSelectedPreset);
  const promptSelectedPreset = useMorfStore((state) => state.promptSelectedPreset);
  const savePreset = useMorfStore((state) => state.savePreset);
  const deletePreset = useMorfStore((state) => state.deletePreset);
  const exportPresetsToFile = useMorfStore((state) => state.exportPresetsToFile);
  const importPresetsFromFile = useMorfStore((state) => state.importPresetsFromFile);
  const importPresets = useMorfStore((state) => state.importPresets);
  const openPresetEditor = useMorfStore((state) => state.openPresetEditor);
  const closePresetEditor = useMorfStore((state) => state.closePresetEditor);

  const [activeCategory, setActiveCategory] = useState<string>('all');
  const [importText, setImportText] = useState('');
  const [showImport, setShowImport] = useState(false);
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setOpen]);

  // Sync the editor draft when the store requests editor mode (e.g. from
  // PromptConsole's "+ 自定义预设" chip or PlanReviewCard's "存为预设").
  useEffect(() => {
    if (!open) return;
    if (editorMode === 'create') {
      setDraft(editorStoreDraft ? editorDraftFromPreset(editorStoreDraft) : defaultEditorDraft());
      setConfirmDeleteId(null);
    } else if (editorMode === 'edit' && editorStoreDraft) {
      setDraft(editorDraftFromPreset(editorStoreDraft));
      setConfirmDeleteId(null);
    }
  }, [open, editorMode, editorStoreDraft]);

  const categories = useMemo(() => {
    const unique = new Set<string>(['all']);
    for (const preset of presets) {
      unique.add(preset.category);
    }
    return Array.from(unique);
  }, [presets]);

  const filteredPresets = useMemo(() => {
    if (activeCategory === 'all') return presets;
    return presets.filter((preset) => preset.category === activeCategory);
  }, [presets, activeCategory]);

  const durationSec = useMemo(() => {
    const first = mediaFiles[0];
    if (!first) return null;
    return first.durationSec !== null && Number.isFinite(first.durationSec) && first.durationSec > 0
      ? first.durationSec
      : null;
  }, [mediaFiles]);

  if (!open) return null;

  const selected = presets.find((preset) => preset.id === selectedPresetId) ?? null;

  const onSaveCopy = async (preset: PresetTemplate): Promise<void> => {
    const copyId = `${preset.id}-custom-${Date.now().toString(36)}`;
    await savePreset({ ...preset, id: copyId, name: `${preset.name}（副本）` });
  };

  const onExport = async (): Promise<void> => {
    await exportPresetsToFile(selectedPresetId ? [selectedPresetId] : undefined);
  };

  const onImportFile = async (): Promise<void> => {
    const ok = await importPresetsFromFile();
    if (ok) setShowImport(false);
  };

  const onImportText = async (): Promise<void> => {
    if (importText.trim().length === 0) return;
    const ok = await importPresets(importText);
    if (ok) {
      setImportText('');
      setShowImport(false);
    }
  };

  const startCreate = (): void => {
    setDraft(defaultEditorDraft());
    openPresetEditor('create', null);
  };

  const startEditSelected = (): void => {
    if (!selected || builtinIds.includes(selected.id)) return;
    const preset = selected;
    openPresetEditor('edit', preset);
  };

  const cancelEditor = (): void => {
    setDraft(null);
    closePresetEditor();
  };

  const updateDraft = (patch: Partial<EditorDraft>): void => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const updateParameter = (index: number, patch: Partial<ParameterDraft>): void => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            parameters: prev.parameters.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)),
          }
        : prev,
    );
  };

  const addParameter = (): void => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            parameters: [
              ...prev.parameters,
              {
                key: `param${prev.parameters.length + 1}`,
                label: '新参数',
                type: 'string',
                defaultValue: '',
                optionsText: '',
              },
            ],
          }
        : prev,
    );
  };

  const removeParameter = (index: number): void => {
    setDraft((prev) =>
      prev ? { ...prev, parameters: prev.parameters.filter((_, i) => i !== index) } : prev,
    );
  };

  const onSaveDraft = async (): Promise<void> => {
    if (!draft) return;
    if (draft.name.trim().length === 0) return;
    if (draft.kind === 'prompt' && draft.promptTemplate.trim().length === 0) return;
    if (draft.kind === 'command' && draft.argvText.trim().length === 0) return;
    setSavingDraft(true);
    const template = presetFromEditorDraft(draft);
    const ok = await savePreset(template);
    setSavingDraft(false);
    if (ok) {
      setDraft(null);
    }
  };

  const onConfirmDelete = async (id: string): Promise<void> => {
    const ok = await deletePreset(id);
    if (ok) setConfirmDeleteId(null);
  };

  // Deterministic multi-range preset: persist the TimeRangeBuilder state into
  // the preset params and either render the chained plan offline or fill the
  // natural-language prompt into PromptConsole.
  const onMultiRangeRender = async (params: {
    mode: TimeRangeMode;
    rangesJson: string;
  }): Promise<void> => {
    const store = useMorfStore.getState();
    store.setPresetParam('mode', params.mode);
    store.setPresetParam('ranges', params.rangesJson);
    await useMorfStore.getState().renderSelectedPreset();
  };

  const onMultiRangeFill = (params: {
    mode: TimeRangeMode;
    rangesJson: string;
    prompt: string;
  }): void => {
    const store = useMorfStore.getState();
    store.setPresetParam('mode', params.mode);
    store.setPresetParam('ranges', params.rangesJson);
    store.setUserPrompt(params.prompt);
    useMorfStore.setState((s) => ({
      ui: { ...s.ui, presetsOpen: false, promptFocusRequest: s.ui.promptFocusRequest + 1 },
    }));
  };

  const draftValid = (() => {
    if (!draft) return false;
    if (draft.name.trim().length === 0) return false;
    if (draft.kind === 'prompt') return draft.promptTemplate.trim().length > 0;
    return draft.argvText.trim().length > 0 && draft.outputExt.trim().length > 0;
  })();

  const isEditorOpen = draft !== null;

  return (
    <div className="fixed inset-x-0 top-[var(--morf-titlebar-height)] bottom-0 z-40 flex justify-end">
      {/* Backdrop scrim */}
      <div
        className="absolute inset-0 bg-[var(--morf-scrim)] backdrop-blur-[2px]"
        onClick={() => setOpen(false)}
        aria-hidden="true"
      />

      {/* Drawer panel */}
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="预设库"
        style={{ boxShadow: 'var(--morf-shadow-drawer)' }}
        className="relative z-10 flex h-full w-[440px] max-w-[calc(100vw-24px)] flex-col border-l border-[var(--morf-border)] bg-[var(--morf-surface)]"
        data-testid="presets-drawer"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--morf-border)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Layers size={14} className="text-[var(--morf-accent)]" aria-hidden />
            <h2 className="text-xs font-semibold tracking-wide text-[var(--morf-text)]">预设库</h2>
            <span className="tabular-nums rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[10.5px] text-[var(--morf-text-muted)]">
              {presets.length} 个模板
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={startCreate}
              className="flex items-center gap-1 rounded-md border border-[var(--morf-accent)]/45 bg-[var(--morf-accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--morf-accent)] transition-colors hover:bg-[var(--morf-accent)] hover:text-[var(--morf-accent-contrast)]"
              title="新建自定义预设"
              data-testid="preset-new"
            >
              <Plus size={12} aria-hidden />
              <span>新建预设</span>
            </button>
            <button
              type="button"
              aria-label="关闭预设库"
              title="关闭 (Esc)"
              className="rounded-md p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
              onClick={() => setOpen(false)}
            >
              <X size={14} aria-hidden />
            </button>
          </div>
        </div>

        {isEditorOpen && draft ? (
          /* ---------------------------- Editor view --------------------------- */
          <div className="flex min-h-0 flex-1 flex-col" data-testid="preset-editor">
            <div className="morf-scroll min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-[var(--morf-text)]">
                  {editorMode === 'edit' ? '编辑自定义预设' : '新建自定义预设'}
                </h3>
                <span className="rounded border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--morf-text-muted)]">
                  morf-preset-v1
                </span>
              </div>

              {/* Kind segmented toggle */}
              <div className="space-y-1">
                <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">预设类型</span>
                <div
                  className="grid grid-cols-2 gap-0.5 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-0.5"
                  role="group"
                  aria-label="预设类型"
                >
                  <button
                    type="button"
                    onClick={() => updateDraft({ kind: 'prompt' })}
                    aria-pressed={draft.kind === 'prompt'}
                    className={`flex items-center justify-center gap-1.5 rounded px-2 py-1.5 text-[11px] font-medium transition-colors ${
                      draft.kind === 'prompt'
                        ? 'bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)] shadow-xs'
                        : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
                    }`}
                  >
                    <FileText size={12} aria-hidden />
                    自然语言指令预设
                  </button>
                  <button
                    type="button"
                    onClick={() => updateDraft({ kind: 'command' })}
                    aria-pressed={draft.kind === 'command'}
                    className={`flex items-center justify-center gap-1.5 rounded px-2 py-1.5 text-[11px] font-medium transition-colors ${
                      draft.kind === 'command'
                        ? 'bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)] shadow-xs'
                        : 'text-[var(--morf-text-muted)] hover:text-[var(--morf-text-secondary)]'
                    }`}
                  >
                    <Play size={11} aria-hidden />
                    FFmpeg 命令模板预设
                  </button>
                </div>
              </div>

              {/* Common fields */}
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">预设名称</span>
                <input
                  type="text"
                  value={draft.name}
                  onChange={(event) => updateDraft({ name: event.target.value })}
                  placeholder="例如：删除片头片尾并压缩"
                  className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 text-xs text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)]"
                />
              </label>

              <div className="grid grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">分类</span>
                  <select
                    value={draft.category}
                    onChange={(event) => updateDraft({ category: event.target.value })}
                    className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 text-xs text-[var(--morf-text)]"
                  >
                    {EDITOR_CATEGORIES.map((category) => (
                      <option key={category} value={category}>
                        {PRESET_CATEGORY_LABEL[category] ?? category}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">执行模式</span>
                  <select
                    value={draft.mode}
                    onChange={(event) => updateDraft({ mode: event.target.value as PlanMode })}
                    className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 text-xs text-[var(--morf-text)]"
                  >
                    <option value="per_file">逐文件处理</option>
                    <option value="merge_all">合并输出</option>
                  </select>
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">说明描述</span>
                <textarea
                  value={draft.description}
                  onChange={(event) => updateDraft({ description: event.target.value })}
                  rows={2}
                  placeholder="说明该预设的用途与注意事项…"
                  className="morf-scroll w-full resize-y rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 text-xs text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)]"
                />
              </label>

              {draft.kind === 'prompt' ? (
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">
                    指令模板（可使用 {'{{参数名}}'} 占位符）
                  </span>
                  <textarea
                    value={draft.promptTemplate}
                    onChange={(event) => updateDraft({ promptTemplate: event.target.value })}
                    rows={3}
                    placeholder="例如：把视频压缩到 {{target}} 以内，尽量保持画质"
                    className="morf-scroll w-full resize-y rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-2 font-mono text-[11px] leading-relaxed text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)]"
                  />
                  <p className="text-[10.5px] leading-relaxed text-[var(--morf-text-muted)]">
                    自然语言指令预设会作为快捷指令填入 AI 指令台，由模型生成完整方案。
                  </p>
                </label>
              ) : (
                <>
                  <div className="grid grid-cols-3 gap-2">
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">输出后缀</span>
                      <input
                        type="text"
                        value={draft.outputSuffix}
                        onChange={(event) => updateDraft({ outputSuffix: event.target.value })}
                        placeholder="_custom"
                        className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2 py-1.5 font-mono text-xs text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)]"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">输出扩展名</span>
                      <input
                        type="text"
                        value={draft.outputExt}
                        onChange={(event) => updateDraft({ outputExt: event.target.value.replace(/^\./, '') })}
                        placeholder="mp4"
                        className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2 py-1.5 font-mono text-xs text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)]"
                      />
                    </label>
                    <div className="block space-y-1">
                      <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">占位符</span>
                      <p className="rounded-md border border-dashed border-[var(--morf-border)] bg-[var(--morf-surface-recessed)]/60 px-2 py-1.5 font-mono text-[10px] leading-tight text-[var(--morf-text-muted)]">
                        {'{{INPUT_0}}'} {'{{OUTPUT}}'}
                      </p>
                    </div>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">
                      FFmpeg 参数模板（不含 ffmpeg 可执行文件名）
                    </span>
                    <textarea
                      value={draft.argvText}
                      onChange={(event) => updateDraft({ argvText: event.target.value })}
                      rows={3}
                      spellCheck={false}
                      placeholder="-i {{INPUT_0}} -c:v libx264 -crf {{crf}} {{OUTPUT}}"
                      className="morf-scroll w-full resize-y rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-2 font-mono text-[11px] leading-relaxed text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)]"
                    />
                  </label>
                </>
              )}

              {/* Parameter slots */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">
                    参数槽位 {draft.parameters.length > 0 ? `(${draft.parameters.length})` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={addParameter}
                    className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--morf-text-secondary)] transition-colors hover:border-[var(--morf-accent)]/50 hover:text-[var(--morf-accent)]"
                  >
                    <Plus size={10.5} aria-hidden />
                    添加参数
                  </button>
                </div>
                {draft.parameters.length === 0 ? (
                  <p className="rounded-md border border-dashed border-[var(--morf-border)] bg-[var(--morf-surface-recessed)]/50 px-2.5 py-2 text-[10.5px] leading-relaxed text-[var(--morf-text-muted)]">
                    暂无参数槽位；可使用 {'{{key}}'} 占位符自动解析，也可点「添加参数」声明中文标签与默认值。
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {draft.parameters.map((parameter, index) => (
                      <li
                        key={index}
                        className="space-y-2 rounded-lg border border-[var(--morf-border)]/80 bg-[var(--morf-surface-recessed)] p-2.5"
                      >
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={parameter.key}
                            onChange={(event) => updateParameter(index, { key: event.target.value })}
                            placeholder="参数键 (如 target)"
                            aria-label={`参数 ${index + 1} 键名`}
                            className="w-24 shrink-0 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)] focus:border-[var(--morf-accent)]"
                          />
                          <input
                            type="text"
                            value={parameter.label}
                            onChange={(event) => updateParameter(index, { label: event.target.value })}
                            placeholder="中文显示标签"
                            aria-label={`参数 ${index + 1} 标签`}
                            className="min-w-0 flex-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text)] focus:border-[var(--morf-accent)]"
                          />
                          <select
                            value={parameter.type}
                            onChange={(event) =>
                              updateParameter(index, { type: event.target.value as PresetParameterType })
                            }
                            aria-label={`参数 ${index + 1} 类型`}
                            className="shrink-0 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text)]"
                          >
                            {(['string', 'number', 'select'] as PresetParameterType[]).map((type) => (
                              <option key={type} value={type}>
                                {PARAM_TYPE_LABEL[type]}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={() => removeParameter(index)}
                            className="shrink-0 rounded-md p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-danger)]"
                            aria-label="移除参数"
                            title="移除该参数"
                          >
                            <Trash2 size={12} aria-hidden />
                          </button>
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type={parameter.type === 'number' ? 'number' : 'text'}
                            value={parameter.defaultValue}
                            onChange={(event) => updateParameter(index, { defaultValue: event.target.value })}
                            placeholder="默认值"
                            aria-label={`参数 ${index + 1} 默认值`}
                            className="tabular-nums min-w-0 flex-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)] focus:border-[var(--morf-accent)]"
                          />
                          {parameter.type === 'select' ? (
                            <input
                              type="text"
                              value={parameter.optionsText}
                              onChange={(event) => updateParameter(index, { optionsText: event.target.value })}
                              placeholder="下拉选项，用逗号分隔"
                              aria-label={`参数 ${index + 1} 选项`}
                              className="min-w-0 flex-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text)] focus:border-[var(--morf-accent)]"
                            />
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {/* Pinned editor footer */}
            <div className="flex shrink-0 items-center gap-2 border-t border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-3.5 py-2.5 text-xs">
              <button
                type="button"
                onClick={() => void onSaveDraft()}
                disabled={!draftValid || savingDraft}
                className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3.5 py-1.5 text-xs font-semibold text-[var(--morf-accent-contrast)] shadow-xs transition-colors hover:bg-[var(--morf-accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                data-testid="preset-editor-save"
              >
                <Check size={12.5} aria-hidden />
                {savingDraft ? '保存中…' : '保存预设'}
              </button>
              <button
                type="button"
                onClick={cancelEditor}
                className="flex items-center gap-1 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-3 py-1.5 text-[11px] font-medium text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
              >
                <X size={11.5} aria-hidden />
                取消
              </button>
              {!draftValid ? (
                <span className="ml-auto text-[10.5px] font-medium text-[var(--morf-warning)]">
                  {draft.name.trim().length === 0
                    ? '请填写预设名称'
                    : draft.kind === 'prompt'
                      ? '请填写指令模板'
                      : '请填写命令模板与扩展名'}
                </span>
              ) : null}
            </div>
          </div>
        ) : (
          <>
            {/* Category filter chips */}
            <div className="morf-scroll flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-3 py-2">
              {categories.map((category) => {
                const active = category === activeCategory;
                const label = PRESET_CATEGORY_LABEL[category] ?? category;
                return (
                  <button
                    key={category}
                    type="button"
                    onClick={() => setActiveCategory(category)}
                    className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                      active
                        ? 'border-[var(--morf-accent)] bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)]'
                        : 'border-[var(--morf-border)] bg-[var(--morf-surface)] text-[var(--morf-text-secondary)] hover:border-[var(--morf-border-strong)] hover:text-[var(--morf-text)]'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {error ? (
              <div className="shrink-0 border-b border-[var(--morf-danger)]/30 bg-[var(--morf-danger)]/10 px-3 py-1.5 text-[11px] text-[var(--morf-danger)]">
                {error}
              </div>
            ) : null}

            {/* Preset list */}
            <div className="morf-scroll min-h-[116px] flex-1 overflow-y-auto p-2.5">
              {loading && presets.length === 0 ? (
                <p className="p-3 text-xs text-[var(--morf-text-muted)]">正在加载预设模板…</p>
              ) : filteredPresets.length === 0 ? (
                <p className="p-4 text-center text-xs text-[var(--morf-text-muted)]">该分类下暂无预设</p>
              ) : (
                <ul className="space-y-1.5">
                  {filteredPresets.map((preset) => {
                    const isSelected = preset.id === selectedPresetId;
                    const isBuiltin = builtinIds.includes(preset.id);
                    const catLabel = PRESET_CATEGORY_LABEL[preset.category] ?? preset.category;
                    const isPrompt = preset.kind === 'prompt';
                    const confirming = confirmDeleteId === preset.id;
                    return (
                      <li key={preset.id}>
                        <div
                          className={`rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                            !isBuiltin ? 'border-l-2 border-l-[var(--morf-accent)]' : ''
                          } ${
                            isSelected
                              ? 'border-[var(--morf-accent)] bg-[var(--morf-accent-soft)]'
                              : 'border-[var(--morf-border)]/70 bg-[var(--morf-surface-recessed)] hover:border-[var(--morf-border-strong)] hover:bg-[var(--morf-surface-hover)]'
                          }`}
                        >
                          <div className="flex items-start gap-1">
                            <button
                              type="button"
                              onClick={() => selectPreset(preset.id)}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate font-medium text-[var(--morf-text)]">{preset.name}</span>
                                {isPrompt ? (
                                  <span className="shrink-0 rounded border border-[var(--morf-cyan)]/40 bg-[var(--morf-cyan)]/10 px-1.5 py-0.2 text-[10px] font-medium text-[var(--morf-cyan)]">
                                    指令
                                  </span>
                                ) : null}
                                {isBuiltin ? (
                                  <span className="shrink-0 rounded border border-[var(--morf-border)] bg-[var(--morf-surface)] px-1.5 py-0.2 text-[10px] text-[var(--morf-text-muted)]">
                                    内置
                                  </span>
                                ) : (
                                  <span className="shrink-0 rounded border border-[var(--morf-accent)]/40 bg-[var(--morf-accent-soft)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--morf-accent)]">
                                    自定义
                                  </span>
                                )}
                                <span className="ml-auto shrink-0 rounded border border-[var(--morf-border)] bg-[var(--morf-surface)] px-1.5 py-0.5 text-[10px] text-[var(--morf-text-muted)]">
                                  {catLabel}
                                </span>
                              </div>
                              <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--morf-text-muted)]">
                                {preset.description}
                              </p>
                            </button>
                            {!isBuiltin ? (
                              <div className="flex shrink-0 items-center gap-0.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    selectPreset(preset.id);
                                    openPresetEditor('edit', preset);
                                  }}
                                  className="rounded p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                                  title="编辑自定义预设"
                                  aria-label={`编辑 ${preset.name}`}
                                >
                                  <Pencil size={11.5} aria-hidden />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(confirming ? null : preset.id)}
                                  className="rounded p-1 text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-danger)]"
                                  title="删除自定义预设"
                                  aria-label={`删除 ${preset.name}`}
                                >
                                  <Trash2 size={11.5} aria-hidden />
                                </button>
                              </div>
                            ) : null}
                          </div>
                          {confirming ? (
                            <div className="mt-2 flex items-center justify-end gap-1.5 rounded-md border border-[var(--morf-danger)]/35 bg-[var(--morf-danger)]/10 px-2 py-1.5">
                              <span className="mr-auto text-[10.5px] font-medium text-[var(--morf-danger)]">
                                确认删除该自定义预设？
                              </span>
                              <button
                                type="button"
                                onClick={() => void onConfirmDelete(preset.id)}
                                className="rounded bg-[var(--morf-danger-solid)] px-2 py-0.5 text-[10.5px] font-semibold text-white transition-colors hover:bg-[var(--morf-danger-solid-hover)]"
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded px-1.5 py-0.5 text-[10.5px] text-[var(--morf-text-secondary)] hover:text-[var(--morf-text)]"
                              >
                                取消
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Selected preset detail / parameter editor */}
            {selected ? (() => {
              const isMultiRangePreset =
                selected.kind === 'multi-range' || selected.id === 'multi-time-range-concat';
              const isTimeRangePreset =
                isMultiRangePreset || selected.id === 'lossless-trim' || selected.id === 'remove-time-range';
              const isSelectedBuiltin = builtinIds.includes(selected.id);
              const multiRangeMode = parseTimeRangeModeParam(paramValues['mode'] ?? 'keep');
              const multiRangeSegments =
                parseTimeRangesParam(paramValues['ranges']) ?? [defaultTimeRangeSegment(durationSec)];
              return (
                <div
                  className={`morf-scroll shrink-0 overflow-y-auto border-t border-[var(--morf-border)] bg-[var(--morf-surface-raised)] text-xs ${
                    isTimeRangePreset ? 'max-h-[68%] space-y-2 p-2.5' : 'max-h-[56%] space-y-2.5 p-3'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="truncate font-semibold text-[var(--morf-text)]">{selected.name}</p>
                    <div className="flex shrink-0 items-center gap-1">
                      <span
                        className={`rounded border px-1.5 py-0.2 text-[10px] ${
                          isSelectedBuiltin
                            ? 'border-[var(--morf-border)] bg-[var(--morf-surface)] text-[var(--morf-text-muted)]'
                            : 'border-[var(--morf-accent)]/40 bg-[var(--morf-accent-soft)] font-medium text-[var(--morf-accent)]'
                        }`}
                      >
                        {isSelectedBuiltin ? '内置' : '自定义'}
                      </span>
                      {selected.kind === 'prompt' ? (
                        <span className="rounded border border-[var(--morf-cyan)]/40 bg-[var(--morf-cyan)]/10 px-1.5 py-0.2 text-[10px] font-medium text-[var(--morf-cyan)]">
                          自然语言指令
                        </span>
                      ) : selected.kind === 'multi-range' ? (
                        <span className="rounded border border-[var(--morf-accent)]/40 bg-[var(--morf-accent-soft)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--morf-accent)]">
                          多区间拼接
                        </span>
                      ) : (
                        <span className="font-mono text-[10.5px] text-[var(--morf-text-muted)]">
                          .{selected.outputExt}
                        </span>
                      )}
                    </div>
                  </div>
                  {selected.description ? (
                    <p className="text-[11px] leading-relaxed text-[var(--morf-text-muted)]">{selected.description}</p>
                  ) : null}

                  {selected.kind === 'prompt' && selected.promptTemplate && !isTimeRangePreset ? (
                    <div className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5">
                      <p className="mb-0.5 text-[10px] tracking-wide text-[var(--morf-text-muted)]">指令模板</p>
                      <p className="font-mono text-[11px] leading-relaxed break-words text-[var(--morf-text-secondary)]">
                        {renderPromptTemplate(selected.promptTemplate, selected, paramValues)}
                      </p>
                    </div>
                  ) : null}
                  {isMultiRangePreset ? (
                    <p className="rounded-md border border-[var(--morf-accent)]/25 bg-[var(--morf-accent-soft)]/40 px-2.5 py-1 text-[10.5px] leading-relaxed text-[var(--morf-text-secondary)]">
                      填写一个或多个区间后，点击「生成方案」会离线直接生成无损裁剪 / 拼接任务链（无需 AI）；点击「填入指令台」则把中文指令填入指令台，可继续补充 AI 自定义要求。
                    </p>
                  ) : null}

                  {/* Interactive H:M:S builder for trim-related presets */}
                  {isMultiRangePreset ? (
                    <TimeRangeBuilder
                      key={selected.id}
                      initialMode={multiRangeMode}
                      initialSegments={multiRangeSegments}
                      durationSec={durationSec}
                      offlineCapability="multi"
                      offlineLabel="生成方案"
                      fillLabel="填入指令台"
                      modeLabels={{ keep: '保留区间', remove: '删除区间' }}
                      onRenderOffline={onMultiRangeRender}
                      onFilled={onMultiRangeFill}
                    />
                  ) : isTimeRangePreset ? (
                    <TimeRangeBuilder
                      key={selected.id}
                      initialMode={selected.id === 'remove-time-range' ? 'remove' : 'keep'}
                      durationSec={durationSec}
                      offlineCapability="single-keep"
                      {...(selected.id === 'lossless-trim'
                        ? {
                            onRenderOffline: async ({ ranges }: { ranges: { start: string; end: string }[] }) => {
                              const only = ranges[0];
                              if (!only) return;
                              setPresetParam('start', only.start);
                              setPresetParam('end', only.end);
                              await useMorfStore.getState().renderSelectedPreset();
                            },
                          }
                        : {})}
                    />
                  ) : selected.parameters.length === 0 ? (
                    <p className="text-[11px] text-[var(--morf-text-muted)]">
                      {selected.kind === 'prompt' ? '此指令预设无需额外参数。' : '此预设无需额外参数，可直接应用。'}
                    </p>
                  ) : (
                    <div className="grid grid-cols-1 gap-2">
                      {selected.parameters.map((parameter) => (
                        <label key={parameter.key} className="block space-y-1">
                          <span className="text-[11px] text-[var(--morf-text-secondary)]">{parameter.label}</span>
                          {parameter.type === 'select' ? (
                            <select
                              value={String(paramValues[parameter.key] ?? parameter.defaultValue)}
                              onChange={(event) => setPresetParam(parameter.key, event.target.value)}
                              className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 font-mono text-xs text-[var(--morf-text)]"
                            >
                              {(parameter.options ?? []).map((option) => (
                                <option key={option} value={option}>
                                  {option}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              type={parameter.type === 'number' ? 'number' : 'text'}
                              value={String(paramValues[parameter.key] ?? parameter.defaultValue)}
                              min={parameter.min}
                              max={parameter.max}
                              onChange={(event) =>
                                setPresetParam(
                                  parameter.key,
                                  parameter.type === 'number' ? Number(event.target.value) : event.target.value,
                                )
                              }
                              className="tabular-nums w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 font-mono text-xs text-[var(--morf-text)]"
                            />
                          )}
                        </label>
                      ))}
                    </div>
                  )}

                  {isTimeRangePreset ? (
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => void onSaveCopy(selected)}
                        className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[10.5px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                        title="保存一份可编辑的自定义副本"
                      >
                        <Save size={11} aria-hidden />
                        另存副本
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {selected.kind === 'prompt' ? (
                        <button
                          type="button"
                          onClick={() => promptSelectedPreset()}
                          className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--morf-accent-contrast)] shadow-xs transition-colors hover:bg-[var(--morf-accent-hover)]"
                          title="将渲染后的自然语言指令填入指令台"
                        >
                          <Wand2 size={12} aria-hidden />
                          一键填入输入框
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => void renderSelectedPreset()}
                            className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--morf-accent-contrast)] shadow-xs transition-colors hover:bg-[var(--morf-accent-hover)]"
                          >
                            <Play size={12} aria-hidden />
                            应用并生成方案
                          </button>
                          {selected.promptTemplate ? (
                            <button
                              type="button"
                              onClick={() => promptSelectedPreset()}
                              className="flex items-center gap-1.5 rounded-lg border border-[var(--morf-accent)]/40 bg-[var(--morf-accent-soft)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--morf-accent)] transition-colors hover:bg-[var(--morf-accent)] hover:text-[var(--morf-accent-contrast)]"
                              title="将对应的自然语言指令填入指令台"
                            >
                              <Wand2 size={11.5} aria-hidden />
                              一键填入输入框
                            </button>
                          ) : null}
                        </>
                      )}
                      <div className="ml-auto flex flex-wrap items-center gap-1">
                        <button
                          type="button"
                          onClick={() => resetPresetParams(selected.id)}
                          className="flex items-center gap-1 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1.5 text-[11px] text-[var(--morf-text-secondary)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                          title="恢复默认参数"
                        >
                          <RotateCcw size={11.5} aria-hidden />
                          重置
                        </button>
                        <button
                          type="button"
                          onClick={() => void onSaveCopy(selected)}
                          className="flex items-center gap-1 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1.5 text-[11px] text-[var(--morf-text-secondary)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                          title="保存一份可编辑的自定义副本"
                        >
                          <Save size={11.5} aria-hidden />
                          另存副本
                        </button>
                        {isSelectedBuiltin ? null : (
                          <>
                            <button
                              type="button"
                              onClick={startEditSelected}
                              className="flex items-center gap-1 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1.5 text-[11px] text-[var(--morf-text-secondary)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                              title="编辑此自定义预设"
                            >
                              <Pencil size={11.5} aria-hidden />
                              编辑
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(selected.id)}
                              className="flex items-center gap-1 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1.5 text-[11px] text-[var(--morf-text-muted)] hover:border-[var(--morf-danger)]/40 hover:text-[var(--morf-danger)]"
                            >
                              <Trash2 size={11.5} aria-hidden />
                              删除
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })() : null}

            {/* Import / Export bar */}
            <div className="flex shrink-0 items-center justify-between border-t border-[var(--morf-border)] px-3.5 py-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void onExport()}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                  data-testid="preset-export-file"
                >
                  <Download size={12} aria-hidden />
                  导出 JSON
                </button>
                <button
                  type="button"
                  onClick={() => void onImportFile()}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                  data-testid="preset-import-file"
                >
                  <Upload size={12} aria-hidden />
                  导入 JSON
                </button>
                <button
                  type="button"
                  onClick={() => setShowImport((value) => !value)}
                  className="rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                  aria-expanded={showImport}
                >
                  {showImport ? '收起粘贴' : '粘贴导入'}
                </button>
              </div>
              <span className="text-[10.5px] text-[var(--morf-text-muted)]">离线可用 · morf-preset-v1</span>
            </div>

            {showImport ? (
              <div className="shrink-0 space-y-2 border-t border-[var(--morf-border)] bg-[var(--morf-surface-raised)] p-3">
                <textarea
                  value={importText}
                  onChange={(event) => setImportText(event.target.value)}
                  rows={4}
                  placeholder="粘贴导出的预设 JSON 内容…"
                  className="morf-scroll w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] p-2 font-mono text-[11px] text-[var(--morf-text)]"
                />
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void onImportText()}
                    disabled={importText.trim().length === 0}
                    className="rounded-md bg-[var(--morf-accent)] px-3 py-1 text-[11px] font-medium text-[var(--morf-accent-contrast)] disabled:opacity-40"
                  >
                    确认导入预设
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowImport(false)}
                    className="rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-muted)] hover:text-[var(--morf-text)]"
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </aside>
    </div>
  );
}
