import { describe, expect, it } from 'vitest';

import {
  isActiveQueueState,
  isAutoClearableState,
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
});
