import { Download, Play, Save, Trash2, Upload, X } from 'lucide-react';
import { useState } from 'react';

import type { PresetTemplate } from '@morf/core';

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
  const exportPresets = useMorfStore((state) => state.exportPresets);
  const importPresets = useMorfStore((state) => state.importPresets);
  const pushNotice = useMorfStore((state) => state.pushNotice);
  const [importText, setImportText] = useState('');
  const [showImport, setShowImport] = useState(false);

  if (!open) return null;

  const selected = presets.find((preset) => preset.id === selectedPresetId) ?? null;

  const onSaveCopy = async (preset: PresetTemplate): Promise<void> => {
    const copyId = `${preset.id}-custom-${Date.now().toString(36)}`;
    await savePreset({ ...preset, id: copyId, name: `${preset.name} (copy)` });
  };

  const onExport = async (): Promise<void> => {
    const json = await exportPresets(selectedPresetId ? [selectedPresetId] : undefined);
    if (json) {
      try {
        await navigator.clipboard.writeText(json);
        pushNotice('success', 'Preset JSON copied to clipboard.');
      } catch {
        pushNotice('info', 'Preset JSON generated (clipboard unavailable).');
      }
    }
  };

  const onImport = async (): Promise<void> => {
    if (importText.trim().length === 0) return;
    const ok = await importPresets(importText);
    if (ok) {
      setImportText('');
      setShowImport(false);
    }
  };

  return (
    <aside
      className="flex w-[340px] shrink-0 flex-col rounded-xl border border-[var(--morf-border)] bg-[var(--morf-surface)]"
      data-testid="presets-drawer"
    >
      <div className="flex items-center justify-between border-b border-[var(--morf-border)] px-3 py-2">
        <h2 className="text-xs font-semibold tracking-wide uppercase">Presets</h2>
        <button
          type="button"
          aria-label="Close presets"
          className="rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)]"
          onClick={() => setOpen(false)}
        >
          <X size={14} aria-hidden />
        </button>
      </div>

      {error ? <div className="px-3 py-1.5 text-[11px] text-[var(--morf-danger)]">{error}</div> : null}

      <div className="morf-scroll min-h-0 flex-1 overflow-y-auto p-2">
        {loading && presets.length === 0 ? (
          <p className="p-2 text-xs text-[var(--morf-text-muted)]">Loading presets…</p>
        ) : (
          <ul className="space-y-1">
            {presets.map((preset) => {
              const isSelected = preset.id === selectedPresetId;
              const isBuiltin = builtinIds.includes(preset.id);
              return (
                <li key={preset.id}>
                  <button
                    type="button"
                    onClick={() => selectPreset(preset.id)}
                    className={`w-full rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ${
                      isSelected
                        ? 'border-[var(--morf-accent)] bg-[var(--morf-accent)]/10'
                        : 'border-transparent hover:bg-[var(--morf-surface-raised)]'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{preset.name}</span>
                      <span className="ml-auto shrink-0 rounded bg-[var(--morf-surface-raised)] px-1.5 py-0.5 text-[10px] text-[var(--morf-text-muted)]">
                        {preset.category}
                      </span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--morf-text-muted)]">
                      {preset.description}
                    </p>
                    {!isBuiltin ? (
                      <span className="mt-1 inline-block text-[10px] text-[var(--morf-accent)]">Custom</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {selected ? (
        <div className="space-y-2 border-t border-[var(--morf-border)] p-3 text-xs">
          <p className="font-medium">{selected.name}</p>
          {selected.parameters.length === 0 ? (
            <p className="text-[11px] text-[var(--morf-text-muted)]">This preset has no parameters.</p>
          ) : (
            selected.parameters.map((parameter) => (
              <label key={parameter.key} className="block space-y-1">
                <span className="text-[11px] text-[var(--morf-text-muted)]">{parameter.label}</span>
                {parameter.type === 'select' ? (
                  <select
                    value={String(paramValues[parameter.key] ?? parameter.defaultValue)}
                    onChange={(event) => setPresetParam(parameter.key, event.target.value)}
                    className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 text-xs"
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
                    className="w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] px-2 py-1 text-xs"
                  />
                )}
              </label>
            ))
          )}

          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => void renderSelectedPreset()}
              className="flex items-center gap-1 rounded-md bg-[var(--morf-accent)] px-2.5 py-1.5 text-xs font-medium text-[var(--morf-accent-contrast)]"
            >
              <Play size={12} aria-hidden />
              Render to plan
            </button>
            <button
              type="button"
              onClick={() => resetPresetParams(selected.id)}
              className="rounded-md border border-[var(--morf-border)] px-2 py-1.5 text-[11px] text-[var(--morf-text-muted)]"
            >
              Reset
            </button>
            <button
              type="button"
              onClick={() => void onSaveCopy(selected)}
              className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] px-2 py-1.5 text-[11px] text-[var(--morf-text-muted)] hover:text-[var(--morf-text)]"
              title="Save a custom copy you can edit"
            >
              <Save size={12} aria-hidden />
              Save copy
            </button>
            {builtinIds.includes(selected.id) ? null : (
              <button
                type="button"
                onClick={() => void deletePreset(selected.id)}
                className="flex items-center gap-1 rounded-md border border-[var(--morf-border)] px-2 py-1.5 text-[11px] text-[var(--morf-text-muted)] hover:text-[var(--morf-danger)]"
              >
                <Trash2 size={12} aria-hidden />
                Delete
              </button>
            )}
          </div>
        </div>
      ) : null}

      <div className="flex items-center gap-1.5 border-t border-[var(--morf-border)] px-3 py-2">
        <button
          type="button"
          onClick={() => void onExport()}
          className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)]"
        >
          <Download size={12} aria-hidden />
          Export JSON
        </button>
        <button
          type="button"
          onClick={() => setShowImport((value) => !value)}
          className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)]"
        >
          <Upload size={12} aria-hidden />
          Import JSON
        </button>
      </div>

      {showImport ? (
        <div className="space-y-2 border-t border-[var(--morf-border)] p-3">
          <textarea
            value={importText}
            onChange={(event) => setImportText(event.target.value)}
            rows={4}
            placeholder='Paste exported preset JSON here…'
            className="morf-scroll w-full rounded border border-[var(--morf-border)] bg-[var(--morf-bg)] p-2 font-mono text-[11px]"
          />
          <button
            type="button"
            onClick={() => void onImport()}
            disabled={importText.trim().length === 0}
            className="rounded-md bg-[var(--morf-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--morf-accent-contrast)] disabled:opacity-40"
          >
            Import presets
          </button>
        </div>
      ) : null}
    </aside>
  );
}
