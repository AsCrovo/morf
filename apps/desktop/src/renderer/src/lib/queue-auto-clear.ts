import type { QueueJobState } from '../../../shared/channels';

const ACTIVE_STATES: QueueJobState[] = ['queued', 'running', 'verifying', 'repairing'];

/** Whether a queue job is still pending or executing. */
export function isActiveQueueState(state: QueueJobState): boolean {
  return ACTIVE_STATES.includes(state);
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
