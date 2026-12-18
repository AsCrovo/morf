import { Maximize2, Minus, Settings, Sparkles, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useMorfStore } from '../store/useMorfStore';

export function Titlebar(): React.JSX.Element {
  const setSettingsOpen = useMorfStore((state) => state.setSettingsOpen);
  const setPresetsOpen = useMorfStore((state) => state.setPresetsOpen);
  const settingsOpen = useMorfStore((state) => state.ui.settingsOpen);
  const presetsOpen = useMorfStore((state) => state.ui.presetsOpen);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.morf) return;
    void window.morf.window.isMaximized().then((result) => {
      if (result.ok) setMaximized(result.data.maximized);
    });
  }, []);

  const onMinimize = (): void => {
    void window.morf?.window.minimize();
  };
  const onMaximizeToggle = async (): Promise<void> => {
    if (!window.morf) return;
    const result = await window.morf.window.maximizeToggle();
    if (result.ok) setMaximized(result.data.maximized);
  };
  const onClose = (): void => {
    void window.morf?.window.close();
  };

  return (
    <header
      className="morf-drag-region flex h-[var(--morf-titlebar-height)] shrink-0 items-center justify-between border-b border-[var(--morf-border)] bg-[var(--morf-surface)] px-3 select-none"
      data-testid="titlebar"
    >
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--morf-accent)] text-[var(--morf-accent-contrast)]">
          <Sparkles size={14} aria-hidden />
        </span>
        <span className="text-sm font-semibold tracking-tight">Morf</span>
        <span className="text-xs text-[var(--morf-text-muted)]">local-first media workbench</span>
      </div>

      <div className="morf-no-drag flex items-center gap-1">
        <button
          type="button"
          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--morf-surface-raised)] ${
            presetsOpen ? 'text-[var(--morf-accent)]' : 'text-[var(--morf-text-muted)]'
          }`}
          onClick={() => setPresetsOpen(!presetsOpen)}
          title="Presets"
        >
          Presets
        </button>
        <button
          type="button"
          className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--morf-surface-raised)] ${
            settingsOpen ? 'text-[var(--morf-accent)]' : 'text-[var(--morf-text-muted)]'
          }`}
          onClick={() => setSettingsOpen(!settingsOpen)}
          title="Settings"
        >
          <Settings size={13} aria-hidden />
          Settings
        </button>
        <span className="mx-1 h-4 w-px bg-[var(--morf-border)]" aria-hidden />
        <button
          type="button"
          aria-label="Minimize window"
          className="flex h-7 w-8 items-center justify-center rounded-md text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)]"
          onClick={onMinimize}
        >
          <Minus size={14} aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Maximize or restore window"
          className="flex h-7 w-8 items-center justify-center rounded-md text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)]"
          onClick={() => void onMaximizeToggle()}
          title={maximized ? 'Restore' : 'Maximize'}
        >
          <Maximize2 size={13} aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Close window"
          className="flex h-7 w-8 items-center justify-center rounded-md text-[var(--morf-text-muted)] hover:bg-[var(--morf-danger)] hover:text-white"
          onClick={onClose}
        >
          <X size={15} aria-hidden />
        </button>
      </div>
    </header>
  );
}
