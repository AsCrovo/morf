import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { withConfigDefaults } from '../src/shared/channels';
import type {
  AppConfig,
  MediaProbeSummary,
  QueueEvent,
  QueueJobRecord,
  QueueJobState,
} from '../src/shared/channels';
import { useMorfStore } from '../src/renderer/src/store/useMorfStore';

function media(path: string): MediaProbeSummary {
  const fileName = path.replace(/\\/g, '/').split('/').pop() ?? path;
  return {
    path,
    fileName,
    ext: 'mp4',
    sizeBytes: 2048,
    formatName: 'mp4',
    durationSec: 30,
    bitRate: 800_000,
    videoStreams: [],
    audioStreams: [],
    subtitleStreams: [],
  };
}

function job(id: string, state: QueueJobState): QueueJobRecord {
  return {
    id,
    job: {
      id,
      title: `job ${id}`,
      inputIndices: [0],
      outputFileName: `${id}.mp4`,
      outputExt: 'mp4',
      argv: ['-i', '{{INPUT_0}}', '{{OUTPUT}}'],
      riskLevel: 'safe',
      explanation: '',
    },
    inputPaths: ['C:\\media\\a.mp4'],
    outputDir: 'C:\\media\\morf-output',
    inputSummaries: [],
    state,
    outputPath: state === 'succeeded' ? `C:\\media\\morf-output\\${id}.mp4` : null,
    attempts: 1,
    repairAttempts: 0,
    progress: null,
    stderrTail: [],
    verification: null,
    error: null,
    skipped: false,
    pid: null,
  };
}

function configure(overrides: Partial<AppConfig> = {}): void {
  useMorfStore.setState((state) => ({
    settings: {
      ...state.settings,
      config: withConfigDefaults({ providers: [], activeProviderId: 'p', ...overrides }),
    },
  }));
}

function setQueue(states: Record<string, QueueJobState>): void {
  useMorfStore.setState((state) => ({
    queue: { ...state.queue, jobs: Object.entries(states).map(([id, s]) => job(id, s)) },
  }));
}

function setMedia(count: number): void {
  const files = Array.from({ length: count }, (_, index) => media(`C:\\media\\clip${index}.mp4`));
  useMorfStore.setState((state) => ({
    media: { ...state.media, files, error: null },
  }));
}

function succeededEvent(id: string, previousState?: QueueJobState): QueueEvent {
  return {
    type: 'state',
    jobId: id,
    timestamp: new Date().toISOString(),
    state: 'succeeded',
    ...(previousState ? { previousState } : {}),
  };
}

function stateEvent(id: string, state: QueueJobState, previousState?: QueueJobState): QueueEvent {
  return {
    type: 'state',
    jobId: id,
    timestamp: new Date().toISOString(),
    state,
    ...(previousState ? { previousState } : {}),
  };
}

function mediaCount(): number {
  return useMorfStore.getState().media.files.length;
}

function hasAutoClearNotice(): boolean {
  return useMorfStore
    .getState()
    .notices.some((notice) => notice.message === '全部任务已完成，已自动清空媒体池');
}

beforeEach(() => {
  useMorfStore.setState({
    media: { files: [], probing: false, error: null },
    prompt: {
      userPrompt: '',
      isPlanning: false,
      activePlan: null,
      planError: null,
      editingCommandJobId: null,
      draftArgv: [],
      conflictPolicy: null,
    },
    queue: {
      jobs: [],
      selectedJobId: null,
      paused: false,
      activeCount: 0,
      enqueuing: false,
      logs: {},
    },
    notices: [],
  });
});

afterEach(() => {
  useMorfStore.setState({ notices: [], media: { files: [], probing: false, error: null } });
});

describe('store auto-clear media pool on complete', () => {
  it('clears the media pool when enabled and the last running job succeeds', () => {
    configure({ autoClearMediaPoolOnComplete: true });
    setMedia(2);
    setQueue({ a: 'running' });

    useMorfStore.getState().handleQueueEvent(succeededEvent('a', 'running'));

    expect(mediaCount()).toBe(0);
    expect(useMorfStore.getState().prompt.activePlan).toBeNull();
    expect(hasAutoClearNotice()).toBe(true);
  });

  it('does not clear when enabled and one job succeeds while another is still queued or running, then clears on the final success', () => {
    configure({ autoClearMediaPoolOnComplete: true });
    setMedia(1);
    setQueue({ a: 'running', b: 'queued' });

    useMorfStore.getState().handleQueueEvent(succeededEvent('a', 'running'));
    expect(mediaCount()).toBe(1);
    expect(hasAutoClearNotice()).toBe(false);

    // B starts running, then succeeds — now nothing active/failed remains.
    useMorfStore.getState().handleQueueEvent(stateEvent('b', 'running', 'queued'));
    expect(mediaCount()).toBe(1);
    useMorfStore.getState().handleQueueEvent(succeededEvent('b', 'running'));
    expect(mediaCount()).toBe(0);
    expect(hasAutoClearNotice()).toBe(true);
  });

  it('does not clear when any job failed or was canceled', () => {
    configure({ autoClearMediaPoolOnComplete: true });
    setMedia(2);
    setQueue({ a: 'failed', b: 'running' });

    useMorfStore.getState().handleQueueEvent(succeededEvent('b', 'running'));
    expect(mediaCount()).toBe(2);
    expect(hasAutoClearNotice()).toBe(false);

    // Same for a canceled job alongside a succeeding job.
    setQueue({ c: 'canceled', d: 'running' });
    useMorfStore.getState().handleQueueEvent(succeededEvent('d', 'running'));
    expect(mediaCount()).toBe(2);
    expect(hasAutoClearNotice()).toBe(false);
  });

  it('does not clear when the setting is disabled even if every job succeeds', () => {
    configure({ autoClearMediaPoolOnComplete: false, autoClearCompleted: true });
    setMedia(2);
    setQueue({ a: 'running' });

    useMorfStore.getState().handleQueueEvent(succeededEvent('a', 'running'));
    expect(mediaCount()).toBe(2);
    expect(hasAutoClearNotice()).toBe(false);
  });

  it('works with autoClearCompleted enabled: succeeded rows vanish but the pool still clears on full success, and stays when a failure exists', () => {
    configure({ autoClearMediaPoolOnComplete: true, autoClearCompleted: true });
    setMedia(1);
    setQueue({ a: 'running', b: 'running' });

    // A succeeds, then the delayed autoClearCompleted snapshot removes its row.
    useMorfStore.getState().handleQueueEvent(succeededEvent('a', 'running'));
    expect(mediaCount()).toBe(1);
    useMorfStore.getState().handleQueueSnapshot([job('b', 'running')], false, 1);
    expect(mediaCount()).toBe(1);

    // B succeeds: only the succeeded row is recorded -> media pool clears.
    useMorfStore.getState().handleQueueEvent(succeededEvent('b', 'running'));
    expect(mediaCount()).toBe(0);
    expect(hasAutoClearNotice()).toBe(true);

    // Failure alongside success: autoClearCompleted may drop the succeeded row,
    // but the failed row remains and keeps the media pool intact.
    useMorfStore.setState({ notices: [] });
    configure({ autoClearMediaPoolOnComplete: true, autoClearCompleted: true });
    setMedia(1);
    setQueue({ c: 'failed', d: 'running' });
    useMorfStore.getState().handleQueueEvent(succeededEvent('d', 'running'));
    expect(mediaCount()).toBe(1);
    useMorfStore.getState().handleQueueSnapshot([job('c', 'failed')], false, 0);
    expect(mediaCount()).toBe(1);
    expect(hasAutoClearNotice()).toBe(false);
  });

  it('never clears when the queue is idle and files are added or a bare snapshot arrives', () => {
    configure({ autoClearMediaPoolOnComplete: true });
    setQueue({});
    setMedia(2);

    useMorfStore.getState().handleQueueSnapshot([], false, 0);
    expect(mediaCount()).toBe(2);

    // Even a stray succeeded event with no active batch to finish must not clear.
    setQueue({ a: 'succeeded' });
    useMorfStore.getState().handleQueueEvent(succeededEvent('a'));
    expect(mediaCount()).toBe(2);
    expect(hasAutoClearNotice()).toBe(false);
  });

  it('does not clear when the media pool is already empty', () => {
    configure({ autoClearMediaPoolOnComplete: true });
    setQueue({ a: 'running' });

    useMorfStore.getState().handleQueueEvent(succeededEvent('a', 'running'));
    expect(mediaCount()).toBe(0);
    expect(hasAutoClearNotice()).toBe(false);
  });
});
