import { Check, FileText, Play, Plus, Trash2, X } from 'lucide-react';

import type {
  PlanMode,
  PresetKind,
  PresetParameter,
  PresetParameterType,
  PresetTemplate,
} from '../../../shared/channels';
import { PRESET_CATEGORY_LABEL, formatArgvPreview, parseArgvLine } from '../lib/format';

export interface ParameterDraft {
  key: string;
  label: string;
  type: PresetParameterType;
  defaultValue: string;
  optionsText: string;
}

export interface EditorDraft {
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

export function defaultEditorDraft(): EditorDraft {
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

export function editorDraftFromPreset(preset: PresetTemplate): EditorDraft {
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

export function presetFromEditorDraft(draft: EditorDraft): PresetTemplate {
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

export function isEditorDraftValid(draft: EditorDraft | null): boolean {
  if (!draft) return false;
  if (draft.name.trim().length === 0) return false;
  if (draft.kind === 'prompt') return draft.promptTemplate.trim().length > 0;
  return draft.argvText.trim().length > 0 && draft.outputExt.trim().length > 0;
}

export interface PresetEditorFormProps {
  draft: EditorDraft;
  editorMode: 'create' | 'edit' | null;
  saving: boolean;
  onChange: (patch: Partial<EditorDraft>) => void;
  onUpdateParameter: (index: number, patch: Partial<ParameterDraft>) => void;
  onAddParameter: () => void;
  onRemoveParameter: (index: number) => void;
  onSave: () => void | Promise<void>;
  onCancel: () => void;
}

export function PresetEditorForm({
  draft,
  editorMode,
  saving,
  onChange,
  onUpdateParameter,
  onAddParameter,
  onRemoveParameter,
  onSave,
  onCancel,
}: PresetEditorFormProps): React.JSX.Element {
  const draftValid = isEditorDraftValid(draft);

  return (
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
              onClick={() => onChange({ kind: 'prompt' })}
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
              onClick={() => onChange({ kind: 'command' })}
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
            onChange={(event) => onChange({ name: event.target.value })}
            placeholder="例如：删除片头片尾并压缩"
            className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2.5 py-1.5 text-xs text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)]"
          />
        </label>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">分类</span>
            <select
              value={draft.category}
              onChange={(event) => onChange({ category: event.target.value })}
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
              onChange={(event) => onChange({ mode: event.target.value as PlanMode })}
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
            onChange={(event) => onChange({ description: event.target.value })}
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
              onChange={(event) => onChange({ promptTemplate: event.target.value })}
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
                  onChange={(event) => onChange({ outputSuffix: event.target.value })}
                  placeholder="_custom"
                  className="w-full rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2 py-1.5 font-mono text-xs text-[var(--morf-text)] transition-colors focus:border-[var(--morf-accent)]"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-[var(--morf-text-secondary)]">输出扩展名</span>
                <input
                  type="text"
                  value={draft.outputExt}
                  onChange={(event) => onChange({ outputExt: event.target.value.replace(/^\./, '') })}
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
                onChange={(event) => onChange({ argvText: event.target.value })}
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
              onClick={onAddParameter}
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
                      onChange={(event) => onUpdateParameter(index, { key: event.target.value })}
                      placeholder="参数键 (如 target)"
                      aria-label={`参数 ${index + 1} 键名`}
                      className="w-24 shrink-0 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)] focus:border-[var(--morf-accent)]"
                    />
                    <input
                      type="text"
                      value={parameter.label}
                      onChange={(event) => onUpdateParameter(index, { label: event.target.value })}
                      placeholder="中文显示标签"
                      aria-label={`参数 ${index + 1} 标签`}
                      className="min-w-0 flex-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 text-[11px] text-[var(--morf-text)] focus:border-[var(--morf-accent)]"
                    />
                    <select
                      value={parameter.type}
                      onChange={(event) =>
                        onUpdateParameter(index, { type: event.target.value as PresetParameterType })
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
                      onClick={() => onRemoveParameter(index)}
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
                      onChange={(event) => onUpdateParameter(index, { defaultValue: event.target.value })}
                      placeholder="默认值"
                      aria-label={`参数 ${index + 1} 默认值`}
                      className="tabular-nums min-w-0 flex-1 rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--morf-text)] focus:border-[var(--morf-accent)]"
                    />
                    {parameter.type === 'select' ? (
                      <input
                        type="text"
                        value={parameter.optionsText}
                        onChange={(event) => onUpdateParameter(index, { optionsText: event.target.value })}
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
          onClick={() => void onSave()}
          disabled={!draftValid || saving}
          className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3.5 py-1.5 text-xs font-semibold text-[var(--morf-accent-contrast)] shadow-xs transition-colors hover:bg-[var(--morf-accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          data-testid="preset-editor-save"
        >
          <Check size={12.5} aria-hidden />
          {saving ? '保存中…' : '保存预设'}
        </button>
        <button
          type="button"
          onClick={onCancel}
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
  );
}
