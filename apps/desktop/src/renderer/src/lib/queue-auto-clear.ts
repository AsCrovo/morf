import type { QueueJobState } from '../../../shared/channels';

const ACTIVE_STATES: QueueJobState[] = ['queued', 'running', 'verifying', 'repairing'];

/** Terminal states that leave the batch unsuccessful and must keep the media pool. */
const UNSUCCESSFUL_STATES: QueueJobState[] = ['failed', 'canceled'];

/** Whether a queue job is still pending or executing. */
export function isActiveQueueState(state: QueueJobState): boolean {
  return ACTIVE_STATES.includes(state);
}

/** Whether a job ended without succeeding (blocks automatic media pool clearing). */
export function isUnsuccessfulQueueState(state: QueueJobState): boolean {
  return UNSUCCESSFUL_STATES.includes(state);
}

/**
 * Decide whether a `succeeded` event should schedule the delayed auto-clear.
 *
 * - Disabled unless `autoClearCompleted` is on.
 * - Final (non-intermediate) jobs always trigger it, showing the completion
 *   toast even while other jobs remain.
 * - Intermediate chain segments only trigger it once no job in the queue is
 *   still active, so dependency tracking for a running chain stays intact.
 */
export function shouldScheduleAutoClear(options: {
  enabled: boolean;
  intermediate: boolean;
  hasActiveJobs: boolean;
}): boolean {
  if (!options.enabled) return false;
  if (!options.intermediate) return true;
  return !options.hasActiveJobs;
}

/** Only `succeeded` jobs may ever be removed by auto-clear. */
export function isAutoClearableState(state: QueueJobState): boolean {
  return state === 'succeeded';
}

/**
 * Input snapshot used to decide whether the media pool should be cleared once
 * a batch finishes. Kept separate from the queue itself so the pure helper is
 * trivially testable.
 */
export interface MediaPoolAutoClearInput {
  /** `config.autoClearMediaPoolOnComplete`. */
  enabled: boolean;
  /** A job in the current batch just transitioned to `succeeded`. */
  justSucceeded: boolean;
  /** Whether active (`queued`/`running`/…) work existed before this event. */
  batchWasActive: boolean;
  /** Job states currently tracked in the queue (after this event). */
  states: QueueJobState[];
  /** Number of files currently in the media pool. */
  mediaPoolLength: number;
}

/**
 * Decide whether the media pool must be cleared right after a batch settles.
 *
 * ALL of the following must hold:
 * 1. `autoClearMediaPoolOnComplete` is enabled.
 * 2. An active batch just finished via a `succeeded` transition — never when
 *    the queue was idle (e.g. the user merely added media files).
 * 3. No job in the current queue/batch is active, failed, or canceled.
 * 4. At least one succeeded job is tracked and the media pool is non-empty.
 *
 * Because failed/canceled rows are never removed by `autoClearCompleted`, the
 * `states` check stays correct even when succeeded rows were already cleared.
 */
export function shouldAutoClearMediaPoolOnComplete(input: MediaPoolAutoClearInput): boolean {
  if (!input.enabled) return false;
  if (!input.justSucceeded) return false;
  if (!input.batchWasActive) return false;
  if (input.mediaPoolLength <= 0) return false;
  const blocked = input.states.some(
    (state) => isActiveQueueState(state) || isUnsuccessfulQueueState(state),
  );
  if (blocked) {
    return false;
  }
  return input.states.some((state) => state === 'succeeded');
}
