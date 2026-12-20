/**
 * Tauri 2 bridge implementing {@link MorfApi} on top of the `@tauri-apps/api`
 * IPC layer. This is the single renderer-side adapter: every method calls a
 * Rust `#[tauri::command]` via `invoke`, and every push event subscribes via
 * `listen`.
 *
 * Each invoke still resolves to an {@link IpcResult} envelope produced by the
 * Rust handlers, so the Zustand store stays identical to the original contract.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';

import {
  MORF_COMMANDS,
  MORF_EVENTS,
  type AppConfigPatch,
  type EnvDetectInput,
  type EnvDownloadFfmpegInput,
  type FfmpegDownloadProgress,
  type IpcResult,
  type MediaExpandPathsInput,
  type MediaProbeInput,
  type MorfApi,
  type NativeDragDropEvent,
  type PlanGenerateInput,
  type PlanRepairInput,
  type PresetDeleteInput,
  type PresetExportInput,
  type PresetImportInput,
  type PresetRenderInput,
  type PresetSaveInput,
  type QueueCancelInput,
  type QueueEnqueueInput,
  type QueueEvent,
  type QueueRetryInput,
  type QueueSnapshot,
  type SettingsDeleteApiKeyInput,
  type SettingsListOllamaModelsInput,
  type SettingsSetApiKeyInput,
  type SettingsTestProviderInput,
  type ShellOpenPathInput,
  type ShellShowInFolderInput,
} from '../../../shared/channels';

function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ === 'object' &&
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== null
  );
}

/**
 * Invoke a Tauri command, defensively normalizing rejections into the same
 * `IpcResult` envelope shape the store expects (Rust handlers already return
 * `IpcResult<T>`, but a serialization or transport error would reject instead).
 */
async function call<T>(command: string, args?: Record<string, unknown>): Promise<IpcResult<T>> {
  try {
    const result = (await invoke(command, args ?? {})) as IpcResult<T> | undefined;
    if (result && typeof result === 'object' && typeof (result as { ok?: unknown }).ok === 'boolean') {
      return result;
    }
    return { ok: true, data: result as T };
  } catch (error) {
    const message =
      typeof error === 'string'
        ? error
        : error instanceof Error
          ? error.message
          : JSON.stringify(error ?? 'Unknown Tauri IPC error');
    return { ok: false, error: { code: 'IPC_TRANSPORT_ERROR', message } };
  }
}

/**
 * Subscribe to a Tauri backend event. `listen` is async, while `MorfApi` event
 * subscriptions are synchronous and return an immediate unsubscribe function.
 * We therefore register the listener eagerly and buffer its teardown so callers
 * can unsubscribe before `listen` resolves without leaking a listener.
 */
function subscribe<T>(eventName: string, listener: (payload: T) => void): () => void {
  if (!isTauriRuntime()) return () => undefined;
  let disposed = false;
  let unlisten: (() => void) | null = null;

  void listen<T>(eventName, (event) => {
    if (disposed) return;
    listener(event.payload);
  })
    .then((off) => {
      if (disposed) {
        off();
      } else {
        unlisten = off;
      }
    })
    .catch(() => {
      // Listening outside a Tauri runtime is a no-op; bootstrap guards on window.morf.
    });

  return () => {
    if (disposed) return;
    disposed = true;
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
  };
}

function pointToCssPosition(position: { x: number; y: number } | undefined): {
  x: number;
  y: number;
} {
  if (!position) return { x: 0, y: 0 };
  const scale =
    typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number' && window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;
  // Tauri reports physical pixels relative to the webview's top-left corner;
  // convert to CSS pixels so DOM elementFromPoint / getBoundingClientRect match.
  return { x: position.x / scale, y: position.y / scale };
}

/** Wrap a native Tauri window action into an `IpcResult` envelope. */
async function windowCall<T>(action: () => Promise<T>): Promise<IpcResult<T>> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      error: { code: 'WINDOW_UNAVAILABLE', message: 'Window controls require the Tauri desktop runtime.' },
    };
  }
  try {
    return { ok: true, data: await action() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: 'WINDOW_ERROR', message } };
  }
}

export function createTauriApi(): MorfApi {
  const api: MorfApi = {
    env: {
      detect: (input?: EnvDetectInput) => call(MORF_COMMANDS.envDetect, { input: input ?? {} }),
      downloadFfmpeg: (input?: EnvDownloadFfmpegInput) =>
        call(MORF_COMMANDS.envDownloadFfmpeg, { input: input ?? {} }),
      cancelDownload: () => call(MORF_COMMANDS.envCancelDownload),
      onDownloadProgress: (listener: (event: FfmpegDownloadProgress) => void) =>
        subscribe<FfmpegDownloadProgress>(MORF_EVENTS.downloadProgress, listener),
    },
    media: {
      expandPaths: (input: MediaExpandPathsInput) =>
        call(MORF_COMMANDS.mediaExpandPaths, { input }),
      probe: (input: MediaProbeInput) => call(MORF_COMMANDS.mediaProbe, { input }),
    },
    plan: {
      generate: (input: PlanGenerateInput) => call(MORF_COMMANDS.planGenerate, { input }),
      repair: (input: PlanRepairInput) => call(MORF_COMMANDS.planRepair, { input }),
      cancel: () => call(MORF_COMMANDS.planCancel),
    },
    queue: {
      enqueue: (input: QueueEnqueueInput) => call(MORF_COMMANDS.queueEnqueue, { input }),
      cancel: (input?: QueueCancelInput) => call(MORF_COMMANDS.queueCancel, { input: input ?? {} }),
      retry: (input: QueueRetryInput) => call(MORF_COMMANDS.queueRetry, { input }),
      pause: () => call(MORF_COMMANDS.queuePause),
      resume: () => call(MORF_COMMANDS.queueResume),
      clearFinished: () => call(MORF_COMMANDS.queueClearFinished),
      clearSucceeded: () => call(MORF_COMMANDS.queueClearSucceeded),
      snapshot: () => call(MORF_COMMANDS.queueSnapshot),
      onEvent: (listener: (event: QueueEvent) => void) =>
        subscribe<QueueEvent>(MORF_EVENTS.queueEvent, listener),
      onSnapshot: (listener: (snapshot: QueueSnapshot) => void) =>
        subscribe<QueueSnapshot>(MORF_EVENTS.queueSnapshot, listener),
    },
    presets: {
      list: () => call(MORF_COMMANDS.presetList),
      builtinIds: () => call(MORF_COMMANDS.presetBuiltinIds),
      save: (input: PresetSaveInput) => call(MORF_COMMANDS.presetSave, { input }),
      remove: (input: PresetDeleteInput) => call(MORF_COMMANDS.presetDelete, { input }),
      export: (input?: PresetExportInput) => call(MORF_COMMANDS.presetExport, { input: input ?? {} }),
      import: (input: PresetImportInput) => call(MORF_COMMANDS.presetImport, { input }),
      exportFile: (input?: PresetExportInput) =>
        call(MORF_COMMANDS.presetExportFile, { input: input ?? {} }),
      importFile: () => call(MORF_COMMANDS.presetImportFile),
      render: (input: PresetRenderInput) => call(MORF_COMMANDS.presetRender, { input }),
    },
    settings: {
      get: () => call(MORF_COMMANDS.settingsGet),
      update: (patch: AppConfigPatch) => call(MORF_COMMANDS.settingsUpdate, { patch }),
      setApiKey: (input: SettingsSetApiKeyInput) =>
        call(MORF_COMMANDS.settingsSetApiKey, { input }),
      deleteApiKey: (input: SettingsDeleteApiKeyInput) =>
        call(MORF_COMMANDS.settingsDeleteApiKey, { input }),
      testProvider: (input: SettingsTestProviderInput) =>
        call(MORF_COMMANDS.settingsTestProvider, { input }),
      listOllamaModels: (input?: SettingsListOllamaModelsInput) =>
        call(MORF_COMMANDS.settingsListOllamaModels, { input: input ?? {} }),
    },
    shell: {
      pickFiles: () => call(MORF_COMMANDS.shellPickFiles),
      pickFolder: () => call(MORF_COMMANDS.shellPickFolder),
      openPath: (input: ShellOpenPathInput) => call(MORF_COMMANDS.shellOpenPath, { input }),
      showInFolder: (input: ShellShowInFolderInput) =>
        call(MORF_COMMANDS.shellShowInFolder, { input }),
    },
    window: {
      minimize: () => windowCall(async () => {
        await getCurrentWindow().minimize();
        return null;
      }),
      maximizeToggle: () => windowCall(async () => {
        const current = getCurrentWindow();
        await current.toggleMaximize();
        const maximized = await current.isMaximized();
        return { maximized };
      }),
      close: () => windowCall(async () => {
        await getCurrentWindow().close();
        return null;
      }),
      isMaximized: () => windowCall(async () => {
        const maximized = await getCurrentWindow().isMaximized();
        return { maximized };
      }),
    },
    getPathsForDroppedFiles: (_files: File[]): string[] => {
      // Tauri 2 delivers real native paths through `onDragDropEvent` instead of
      // the HTML5 DataTransfer (which only exposes in-memory File objects).
      return [];
    },
    onDragDrop: (listener: (event: NativeDragDropEvent) => void) => {
      if (!isTauriRuntime()) return () => undefined;
      let disposed = false;
      let unlisten: (() => void) | null = null;
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          if (disposed) return;
          const payload = event.payload;
          switch (payload.type) {
            case 'enter':
              listener({
                type: 'enter',
                paths: payload.paths,
                position: pointToCssPosition(payload.position),
              });
              break;
            case 'over':
              listener({ type: 'over', position: pointToCssPosition(payload.position) });
              break;
            case 'drop':
              listener({
                type: 'drop',
                paths: payload.paths,
                position: pointToCssPosition(payload.position),
              });
              break;
            case 'leave':
              listener({ type: 'leave' });
              break;
            default:
              break;
          }
        })
        .then((off) => {
          if (disposed) off();
          else unlisten = off;
        })
        .catch(() => {
          // Webview drag-drop is only available inside Tauri.
        });
      return () => {
        if (disposed) return;
        disposed = true;
        if (unlisten) {
          unlisten();
          unlisten = null;
        }
      };
    },
  };
  return api;
}

let singleton: MorfApi | null = null;

/**
 * Return the process-wide Tauri bridge, creating it lazily. Also attaches it
 * to `window.morf` so components that read `window.morf` directly keep
 * working without any host-specific preload script.
 */
export function getMorfApi(): MorfApi {
  if (singleton === null) {
    singleton = createTauriApi();
  }
  if (typeof window !== 'undefined') {
    const target = window as unknown as { morf?: MorfApi };
    if (!target.morf) {
      target.morf = singleton;
    }
  }
  return singleton;
}

