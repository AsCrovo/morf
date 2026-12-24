import { describe, expect, it } from 'vitest';

import {
  isActiveQueueState,
  isAutoClearableState,
  isUnsuccessfulQueueState,
  shouldAutoClearMediaPoolOnComplete,
  shouldScheduleAutoClear,
} from '../src/renderer/src/lib/queue-auto-clear';
import type { QueueJobState } from '../src/shared/channels';

describe('autoClearCompleted policy helpers', () => {
  it('treats queued/running/verifying/repairing as active and terminal states as inactive', () => {
    const active: QueueJobState[] = ['queued', 'running', 'verifying', 'repairing'];
    const inactive: QueueJobState[] = ['succeeded', 'failed', 'canceled'];
    for (const state of active) expect(isActiveQueueState(state)).toBe(true);
    for (const state of inactive) expect(isActiveQueueState(state)).toBe(false);
  });

  it('never auto-clears anything except succeeded jobs', () => {
    expect(isAutoClearableState('succeeded')).toBe(true);
    for (const state of [
      'queued',
      'running',
      'verifying',
      'repairing',
      'failed',
      'canceled',
    ] as QueueJobState[]) {
      expect(isAutoClearableState(state)).toBe(false);
    }
  });

  it('schedules only when autoClearCompleted is enabled', () => {
    expect(
      shouldScheduleAutoClear({ enabled: false, intermediate: false, hasActiveJobs: false }),
    ).toBe(false);
    expect(
      shouldScheduleAutoClear({ enabled: false, intermediate: true, hasActiveJobs: true }),
    ).toBe(false);
  });

  it('schedules for final jobs immediately and for intermediate segments only once no job is active', () => {
    expect(
      shouldScheduleAutoClear({ enabled: true, intermediate: false, hasActiveJobs: true }),
    ).toBe(true);
    expect(
      shouldScheduleAutoClear({ enabled: true, intermediate: false, hasActiveJobs: false }),
    ).toBe(true);
    // A chain's intermediate segment must not trigger clearing while dependents run.
    expect(
      shouldScheduleAutoClear({ enabled: true, intermediate: true, hasActiveJobs: true }),
    ).toBe(false);
    expect(
      shouldScheduleAutoClear({ enabled: true, intermediate: true, hasActiveJobs: false }),
    ).toBe(true);
  });

  it('treats failed/canceled as unsuccessful and everything else as successful/pending', () => {
    expect(isUnsuccessfulQueueState('failed')).toBe(true);
    expect(isUnsuccessfulQueueState('canceled')).toBe(true);
    for (const state of ['queued', 'running', 'verifying', 'repairing', 'succeeded'] as QueueJobState[]) {
      expect(isUnsuccessfulQueueState(state)).toBe(false);
    }
  });
});

describe('shouldAutoClearMediaPoolOnComplete policy helper', () => {
  const base = {
    enabled: true,
    justSucceeded: true,
    batchWasActive: true,
    states: ['succeeded'] as QueueJobState[],
    mediaPoolLength: 2,
  };

  it('clears when enabled and the last running job of the batch succeeds', () => {
    expect(shouldAutoClearMediaPoolOnComplete(base)).toBe(true);
    // Multiple jobs that all succeeded also clear.
    expect(
      shouldAutoClearMediaPoolOnComplete({ ...base, states: ['succeeded', 'succeeded'] }),
    ).toBe(true);
  });

  it('does not clear while any job is still queued/running/verifying/repairing', () => {
    for (const active of ['queued', 'running', 'verifying', 'repairing'] as QueueJobState[]) {
      expect(
        shouldAutoClearMediaPoolOnComplete({ ...base, states: ['succeeded', active] }),
      ).toBe(false);
    }
  });

  it('does not clear when any job failed or was canceled', () => {
    for (const bad of ['failed', 'canceled'] as QueueJobState[]) {
      expect(
        shouldAutoClearMediaPoolOnComplete({ ...base, states: ['succeeded', bad] }),
      ).toBe(false);
      // Even when the failed job is the only remaining row after succeeded rows were cleared.
      expect(shouldAutoClearMediaPoolOnComplete({ ...base, states: [bad] })).toBe(false);
    }
  });

  it('does not clear when the setting is disabled', () => {
    expect(shouldAutoClearMediaPoolOnComplete({ ...base, enabled: false })).toBe(false);
  });

  it('does not clear on idle/empty batches or when no succeeded transition happened', () => {
    expect(shouldAutoClearMediaPoolOnComplete({ ...base, batchWasActive: false })).toBe(false);
    expect(shouldAutoClearMediaPoolOnComplete({ ...base, justSucceeded: false })).toBe(false);
    expect(shouldAutoClearMediaPoolOnComplete({ ...base, states: [] })).toBe(false);
  });

  it('does not clear when the media pool is already empty', () => {
    expect(shouldAutoClearMediaPoolOnComplete({ ...base, mediaPoolLength: 0 })).toBe(false);
  });
});
