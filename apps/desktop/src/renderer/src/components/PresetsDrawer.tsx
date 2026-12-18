import { Download, Layers, Play, RotateCcw, Save, Trash2, Upload, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import type { PresetTemplate } from '../../../shared/channels';

import { PRESET_CATEGORY_LABEL } from '../lib/format';
import { useMorfStore } from '../store/useMorfStore';

export function PresetsDrawer(): React.JSX.Element | null {
  const open = useMorfStore((state) => state.ui.presetsOpen);
  const presets = useMorfStore((state) => state.presets.presets);
  const builtinIds = useMorfStore((state) => state.presets.builtinIds);
  const selectedPresetId = useMorfStore((state) => state.presets.selectedPresetId);
  const paramValues = useMorfStore((state) => state.presets.paramValues);
  const loading = useMorfStore((state) => state.presets.loading);
  const error = useMorfStore((state) => state.presets.error);
  const setOpen = useMorfStore((state) => state.setPresetsOpen);
  const selectPreset = useMorfStore((state) => state.selectPreset);
  const setPresetParam = useMorfStore((state) => state.setPresetParam);
  const resetPresetParams = useMorfStore((state) => state.resetPresetParams);
  const renderSelectedPreset = useMorfStore((state) => state.renderSelectedPreset);
  const savePreset = useMorfStore((state) => state.savePreset);
  const deletePreset = useMorfStore((state) => state.deletePreset);
  const exportPresetsToFile = useMorfStore((state) => state.exportPresetsToFile);
  const importPresetsFromFile = useMorfStore((state) => state.importPresetsFromFile);
  const importPresets = useMorfStore((state) => state.importPresets);

  const [activeCategory, setActiveCategory] = useState<string>('all');
  const [importText, setImportText] = useState('');
  const [showImport, setShowImport] = useState(false);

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
        className="relative z-10 flex h-full w-[400px] max-w-[calc(100vw-24px)] flex-col border-l border-[var(--morf-border)] bg-[var(--morf-surface)]"
        data-testid="presets-drawer"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--morf-border)] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Layers size={14} className="text-[var(--morf-accent)]" aria-hidden />
            <h2 className="text-xs font-semibold tracking-wide text-[var(--morf-text)]">预设库</h2>
            <span className="tabular-nums rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[10.5px] text-[var(--morf-text-muted)]">
              {presets.length} 个模板
            </span>
          </div>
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
        <div className="morf-scroll min-h-0 flex-1 overflow-y-auto p-2.5">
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
                return (
                  <li key={preset.id}>
                    <button
                      type="button"
                      onClick={() => selectPreset(preset.id)}
                      className={`w-full rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                        isSelected
                          ? 'border-[var(--morf-accent)] bg-[var(--morf-accent-soft)]'
                          : 'border-[var(--morf-border)]/70 bg-[var(--morf-surface-recessed)] hover:border-[var(--morf-border-strong)] hover:bg-[var(--morf-surface-hover)]'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-[var(--morf-text)]">{preset.name}</span>
                        {!isBuiltin ? (
                          <span className="shrink-0 rounded border border-[var(--morf-accent)]/35 bg-[var(--morf-accent-soft)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--morf-accent)]">
                            自定义
                          </span>
                        ) : null}
                        <span className="ml-auto shrink-0 rounded border border-[var(--morf-border)] bg-[var(--morf-surface)] px-1.5 py-0.5 text-[10px] text-[var(--morf-text-muted)]">
                          {catLabel}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--morf-text-muted)]">
                        {preset.description}
                      </p>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Selected preset parameter editor */}
        {selected ? (
          <div className="shrink-0 space-y-2.5 border-t border-[var(--morf-border)] bg-[var(--morf-surface-raised)] p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate font-semibold text-[var(--morf-text)]">{selected.name}</p>
              <span className="shrink-0 font-mono text-[10.5px] text-[var(--morf-text-muted)]">
                .{selected.outputExt}
              </span>
            </div>

            {selected.parameters.length === 0 ? (
              <p className="text-[11px] text-[var(--morf-text-muted)]">此预设无需额外参数，可直接应用。</p>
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

            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => void renderSelectedPreset()}
                className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--morf-accent-contrast)] transition-colors hover:bg-[var(--morf-accent-hover)]"
              >
                <Play size={12} aria-hidden />
                应用并生成方案
              </button>
              <button
                type="button"
                onClick={() => resetPresetParams(selected.id)}
                className="flex items-center gap-1 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-[11px] text-[var(--morf-text-secondary)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                title="恢复默认参数"
              >
                <RotateCcw size={11.5} aria-hidden />
                重置
              </button>
              <button
                type="button"
                onClick={() => void onSaveCopy(selected)}
                className="flex items-center gap-1 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-[11px] text-[var(--morf-text-secondary)] hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)]"
                title="保存一份可编辑的自定义副本"
              >
                <Save size={11.5} aria-hidden />
                另存副本
              </button>
              {builtinIds.includes(selected.id) ? null : (
                <button
                  type="button"
                  onClick={() => void deletePreset(selected.id)}
                  className="flex items-center gap-1 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface)] px-2.5 py-1.5 text-[11px] text-[var(--morf-text-muted)] hover:border-[var(--morf-danger)]/40 hover:text-[var(--morf-danger)]"
                >
                  <Trash2 size={11.5} aria-hidden />
                  删除
                </button>
              )}
            </div>
          </div>
        ) : null}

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
      </aside>
    </div>
  );
}
