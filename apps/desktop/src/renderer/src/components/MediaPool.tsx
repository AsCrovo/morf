import {
  FileAudio,
  FileImage,
  FileVideo,
  FolderOpen,
  FolderOutput,
  LoaderCircle,
  Plus,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { MediaProbeSummary } from '../../../shared/channels';

import { extractMediaChips, formatBytes, formatDuration, isImageMedia } from '../lib/format';
import { useMorfStore } from '../store/useMorfStore';

function MediaIcon({ file }: { file: MediaProbeSummary }): React.JSX.Element {
  if (isImageMedia(file)) {
    return <FileImage size={15} className="text-[var(--morf-cyan)]" aria-hidden />;
  }
  if (file.videoStreams.length > 0) {
    return <FileVideo size={15} className="text-[var(--morf-accent)]" aria-hidden />;
  }
  return <FileAudio size={15} className="text-[var(--morf-success)]" aria-hidden />;
}

export function MediaPool(): React.JSX.Element {
  const files = useMorfStore((state) => state.media.files);
  const probing = useMorfStore((state) => state.media.probing);
  const error = useMorfStore((state) => state.media.error);
  const config = useMorfStore((state) => state.settings.config);
  const pickFiles = useMorfStore((state) => state.pickFiles);
  const pickFolder = useMorfStore((state) => state.pickFolder);
  const removeMedia = useMorfStore((state) => state.removeMedia);
  const clearMedia = useMorfStore((state) => state.clearMedia);
  const addPaths = useMorfStore((state) => state.addPaths);
  const pushNotice = useMorfStore((state) => state.pushNotice);
  const setSettingsOpen = useMorfStore((state) => state.setSettingsOpen);

  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const sectionRef = useRef<HTMLElement | null>(null);

  // Tauri 2 native OS drag & drop: WebView2 replaces the HTML5 drag-drop handler
  // when `dragDropEnabled` is true, so absolute Windows paths — including dropped
  // folders — arrive exclusively through `onDragDropEvent`. Hit-test the physical
  // pointer position (converted to CSS pixels) against the media pool bounds to
  // drive the exact M2-B drag-over highlight only while hovering this panel.
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.morf : undefined;
    if (!bridge?.onDragDrop) return undefined;
    const insidePool = (position: { x: number; y: number }): boolean => {
      const rect = sectionRef.current?.getBoundingClientRect();
      if (!rect) return false;
      return (
        position.x >= rect.left &&
        position.x <= rect.right &&
        position.y >= rect.top &&
        position.y <= rect.bottom
      );
    };
    return bridge.onDragDrop((event) => {
      switch (event.type) {
        case 'enter':
          setDragOver(insidePool(event.position));
          break;
        case 'over':
          setDragOver(insidePool(event.position));
          break;
        case 'leave':
          setDragOver(false);
          break;
        case 'drop': {
          setDragOver(false);
          if (!insidePool(event.position)) return;
          if (event.paths.length === 0) {
            pushNotice('warning', '未能解析拖入文件的本地路径。');
            return;
          }
          void addPaths(event.paths);
          break;
        }
      }
    });
  }, [addPaths, pushNotice]);

  const onDrop = async (event: React.DragEvent<HTMLElement>): Promise<void> => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    if (!window.morf) return;
    const dropped = Array.from(event.dataTransfer.files ?? []);
    const paths = window.morf.getPathsForDroppedFiles(dropped);
    if (paths.length === 0) {
      pushNotice('warning', '未能解析拖入文件的本地路径。');
      return;
    }
    await addPaths(paths);
  };

  const outputRuleLabel = !config
    ? '源文件同目录 /morf-output'
    : config.outputDirMode === 'custom'
      ? config.customOutputDir || '未选择自定义目录'
      : `源文件同目录 /${config.outputSubfolder || 'morf-output'}`;

  return (
    <section
      ref={sectionRef}
      className={`morf-card relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl transition-all ${
        dragOver ? 'border-[var(--morf-accent)] ring-2 ring-[var(--morf-accent)]/35' : ''
      }`}
      onDragEnter={(event) => {
        event.preventDefault();
        dragDepth.current += 1;
        setDragOver(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        dragDepth.current -= 1;
        if (dragDepth.current <= 0) {
          dragDepth.current = 0;
          setDragOver(false);
        }
      }}
      onDrop={(event) => void onDrop(event)}
      data-testid="media-pool"
    >
      {/* Drag-over visual cue */}
      {dragOver ? (
        <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-[var(--morf-accent)] bg-[var(--morf-surface)]/92 backdrop-blur-[2px]">
          <UploadCloud size={26} className="text-[var(--morf-accent)]" aria-hidden />
          <span className="text-xs font-medium text-[var(--morf-accent)]">松开以导入媒体文件或文件夹</span>
        </div>
      ) : null}

      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-[var(--morf-border)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2 className="shrink-0 whitespace-nowrap text-xs font-semibold tracking-wide text-[var(--morf-text)]">
            媒体池
          </h2>
          <span className="tabular-nums shrink-0 whitespace-nowrap rounded-full border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--morf-text-muted)]">
            {files.length} 个文件
          </span>
          {probing ? (
            <LoaderCircle size={12} className="shrink-0 animate-spin text-[var(--morf-accent)]" aria-hidden />
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => void pickFiles()}
            disabled={probing}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] font-medium text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)] disabled:opacity-45 lg:px-2"
            title="添加媒体文件"
          >
            <Plus size={12.5} aria-hidden />
            <span>添加文件</span>
          </button>
          <button
            type="button"
            onClick={() => void pickFolder()}
            disabled={probing}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] font-medium text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)] disabled:opacity-45 lg:px-2"
            title="递归导入文件夹"
          >
            <FolderOpen size={12.5} aria-hidden />
            <span>文件夹</span>
          </button>
          <button
            type="button"
            onClick={clearMedia}
            disabled={files.length === 0 || probing}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-[var(--morf-text-muted)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-danger)] disabled:opacity-35"
            title="清空媒体池"
            aria-label="清空媒体池"
          >
            <Trash2 size={12.5} aria-hidden />
          </button>
        </div>
      </div>

      {error ? (
        <div className="shrink-0 border-b border-[var(--morf-danger)]/30 bg-[var(--morf-danger)]/10 px-3 py-1.5 text-[11px] text-[var(--morf-danger)]">
          {error}
        </div>
      ) : null}

      {/* Body */}
      {files.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-5 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-dashed border-[var(--morf-border-strong)] bg-[var(--morf-surface-raised)] text-[var(--morf-accent)]">
            <UploadCloud size={20} aria-hidden />
          </div>
          <div className="space-y-1">
            <p className="text-xs font-medium text-[var(--morf-text)]">拖入音视频或图片文件至此</p>
            <p className="text-[11px] text-[var(--morf-text-muted)]">支持批量导入或直接拖入整个文件夹</p>
          </div>
          <div className="rounded-md border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-2.5 py-1 font-mono text-[10px] tracking-wide text-[var(--morf-text-muted)]">
            MP4 / MKV / MOV / MP3 / FLAC / PNG / WEBP
          </div>
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => void pickFiles()}
              disabled={probing}
              className="flex items-center gap-1.5 rounded-lg bg-[var(--morf-accent)] px-3 py-1.5 text-xs font-medium text-[var(--morf-accent-contrast)] transition-colors hover:bg-[var(--morf-accent-hover)] disabled:opacity-50"
            >
              <Plus size={13} aria-hidden />
              添加文件
            </button>
            <button
              type="button"
              onClick={() => void pickFolder()}
              disabled={probing}
              className="flex items-center gap-1.5 rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-3 py-1.5 text-xs font-medium text-[var(--morf-text-secondary)] transition-colors hover:bg-[var(--morf-surface-hover)] hover:text-[var(--morf-text)] disabled:opacity-50"
            >
              <FolderOpen size={13} aria-hidden />
              添加文件夹
            </button>
          </div>
          {probing ? (
            <span className="text-[11px] text-[var(--morf-accent)]">正在扫描与探测媒体流信息…</span>
          ) : null}
        </div>
      ) : (
        <ul className="morf-scroll min-h-0 flex-1 divide-y divide-[var(--morf-border)] overflow-y-auto">
          {files.map((file, index) => {
            const chips = extractMediaChips(file);
            return (
              <li
                key={file.path}
                className="group flex items-start gap-2.5 px-3 py-2.5 text-xs transition-colors hover:bg-[var(--morf-surface-hover)]/70"
              >
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--morf-border)] bg-[var(--morf-surface-raised)]">
                  <MediaIcon file={file} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="tabular-nums shrink-0 rounded bg-[var(--morf-surface-recessed)] px-1 py-0.2 font-mono text-[10px] text-[var(--morf-text-muted)]">
                      #{index}
                    </span>
                    <span
                      className="truncate font-medium text-[var(--morf-text)]"
                      title={file.path}
                    >
                      {file.fileName}
                    </span>
                  </div>

                  {/* Metadata chip row */}
                  <div className="tabular-nums mt-1.5 flex flex-wrap items-center gap-1 text-[10.5px]">
                    {chips.primary.map((item) => (
                      <span
                        key={item}
                        className="rounded border border-[var(--morf-border)] bg-[var(--morf-surface-recessed)] px-1.5 py-0.5 text-[var(--morf-text-secondary)]"
                      >
                        {item}
                      </span>
                    ))}
                    {chips.bitDepthLabel ? (
                      <span className="rounded border border-[var(--morf-accent)]/30 bg-[var(--morf-accent-soft)] px-1.5 py-0.5 font-medium text-[var(--morf-accent)]">
                        {chips.bitDepthLabel}
                      </span>
                    ) : null}
                    {chips.hasHdr ? (
                      <span className="rounded border border-[var(--morf-warning)]/35 bg-[var(--morf-warning)]/14 px-1.5 py-0.5 font-semibold text-[var(--morf-warning)]">
                        HDR
                      </span>
                    ) : null}
                  </div>

                  {/* Secondary info: duration, tracks, size */}
                  <div className="tabular-nums mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--morf-text-muted)]">
                    {file.durationSec !== null ? <span>{formatDuration(file.durationSec)}</span> : null}
                    {file.durationSec !== null ? <span>·</span> : null}
                    <span>{formatBytes(file.sizeBytes)}</span>
                    {chips.trackLabel ? (
                      <>
                        <span>·</span>
                        <span>{chips.trackLabel}</span>
                      </>
                    ) : null}
                  </div>
                </div>

                <button
                  type="button"
                  aria-label={`移除 ${file.fileName}`}
                  title="从媒体池移除"
                  className="mt-0.5 shrink-0 rounded-md p-1 text-[var(--morf-text-muted)] opacity-75 transition-colors group-hover:opacity-100 hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-danger)]"
                  onClick={() => removeMedia(file.path)}
                >
                  <X size={13} aria-hidden />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {/* Sticky bottom bar: output directory rule */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--morf-border)] bg-[var(--morf-surface-raised)] px-3 py-1.5 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5 text-[var(--morf-text-muted)]" title={outputRuleLabel}>
          <FolderOutput size={12.5} className="shrink-0 text-[var(--morf-text-secondary)]" aria-hidden />
          <span className="shrink-0">输出：</span>
          <span className="truncate font-mono text-[10.5px] text-[var(--morf-text-secondary)]">
            {outputRuleLabel}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--morf-accent)] transition-colors hover:bg-[var(--morf-accent-soft)]"
        >
          修改
        </button>
      </div>
    </section>
  );
}
