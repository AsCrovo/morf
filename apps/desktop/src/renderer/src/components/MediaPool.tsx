import { FileAudio, FileImage, FileVideo, FolderOpen, Plus, Trash2, X } from 'lucide-react';
import { useRef, useState } from 'react';

import type { MediaProbeSummary } from '@morf/core';

import { formatBytes, formatDuration, isImageMedia, mediaBadge } from '../lib/format';
import { useMorfStore } from '../store/useMorfStore';

function MediaIcon({ file }: { file: MediaProbeSummary }): React.JSX.Element {
  if (isImageMedia(file)) return <FileImage size={16} aria-hidden />;
  if (file.videoStreams.length > 0) return <FileVideo size={16} aria-hidden />;
  return <FileAudio size={16} aria-hidden />;
}

export function MediaPool(): React.JSX.Element {
  const files = useMorfStore((state) => state.media.files);
  const probing = useMorfStore((state) => state.media.probing);
  const error = useMorfStore((state) => state.media.error);
  const pickFiles = useMorfStore((state) => state.pickFiles);
  const pickFolder = useMorfStore((state) => state.pickFolder);
  const removeMedia = useMorfStore((state) => state.removeMedia);
  const clearMedia = useMorfStore((state) => state.clearMedia);
  const addPaths = useMorfStore((state) => state.addPaths);
  const pushNotice = useMorfStore((state) => state.pushNotice);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);

  const onDrop = async (event: React.DragEvent<HTMLElement>): Promise<void> => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    if (!window.morf) return;
    const dropped = Array.from(event.dataTransfer.files ?? []);
    const paths = window.morf.getPathsForDroppedFiles(dropped);
    if (paths.length === 0) {
      pushNotice('warning', 'Could not resolve dropped files to local paths.');
      return;
    }
    await addPaths(paths);
  };

  return (
    <section
      className={`flex min-h-0 flex-1 flex-col rounded-xl border bg-[var(--morf-surface)] transition-colors ${
        dragOver ? 'border-[var(--morf-accent)]' : 'border-[var(--morf-border)]'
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
      <div className="flex items-center justify-between gap-2 border-b border-[var(--morf-border)] px-3 py-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold tracking-wide uppercase">Media Pool</h2>
          <span className="rounded-full bg-[var(--morf-surface-raised)] px-2 py-0.5 text-[11px] text-[var(--morf-text-muted)]">
            {files.length} {files.length === 1 ? 'file' : 'files'}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void pickFiles()}
            disabled={probing}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-text)] disabled:opacity-50"
            title="Add media files"
          >
            <Plus size={13} aria-hidden />
            Files
          </button>
          <button
            type="button"
            onClick={() => void pickFolder()}
            disabled={probing}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-text)] disabled:opacity-50"
            title="Add a folder recursively"
          >
            <FolderOpen size={13} aria-hidden />
            Folder
          </button>
          <button
            type="button"
            onClick={clearMedia}
            disabled={files.length === 0 || probing}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--morf-text-muted)] hover:bg-[var(--morf-surface-raised)] hover:text-[var(--morf-danger)] disabled:opacity-40"
            title="Clear the media pool"
          >
            <Trash2 size={13} aria-hidden />
            Clear
          </button>
        </div>
      </div>

      {error ? (
        <div className="border-b border-[var(--morf-border)] px-3 py-1.5 text-xs text-[var(--morf-danger)]">
          {error}
        </div>
      ) : null}

      {files.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--morf-text-muted)]">
          <Plus size={22} aria-hidden />
          <p className="max-w-xs">
            Drop video, audio, or image files here, or use <strong>Files</strong> / <strong>Folder</strong> to
            build your media pool.
          </p>
          {probing ? <span className="text-[var(--morf-accent)]">Scanning and probing…</span> : null}
        </div>
      ) : (
        <ul className="morf-scroll flex-1 divide-y divide-[var(--morf-border)] overflow-y-auto">
          {files.map((file, index) => (
            <li
              key={file.path}
              className="flex items-start gap-2 px-3 py-2 text-xs hover:bg-[var(--morf-surface-raised)]"
            >
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--morf-surface-raised)] text-[var(--morf-text-muted)]">
                <MediaIcon file={file} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="shrink-0 font-mono text-[10px] text-[var(--morf-text-muted)]">#{index}</span>
                  <span className="truncate font-medium" title={file.path}>
                    {file.fileName}
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--morf-text-muted)]">
                  <span>{mediaBadge(file)}</span>
                  <span>·</span>
                  <span>{formatBytes(file.sizeBytes)}</span>
                  <span>·</span>
                  <span>{formatDuration(file.durationSec)}</span>
                  {file.videoStreams.some((stream) => stream.isHdr) ? (
                    <span className="rounded bg-[var(--morf-accent)]/15 px-1 text-[var(--morf-accent)]">HDR</span>
                  ) : null}
                </div>
              </div>
              <button
                type="button"
                aria-label={`Remove ${file.fileName}`}
                className="mt-1 rounded p-1 text-[var(--morf-text-muted)] hover:bg-[var(--morf-border)] hover:text-[var(--morf-danger)]"
                onClick={() => removeMedia(file.path)}
              >
                <X size={13} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
