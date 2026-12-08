/**
 * Coach alerts for agent (MCP) writes. The app alerts subscribed coaches when a trainee logs a meal, weight, workout,
 * cardio or enough water (coachAlertDetector). Agent writes go through updateTraineeAtomic directly, so they must raise
 * the same alerts, otherwise the coach is blind to what the agent logged. They are queued with the longer agent delay
 * (see coachAlertQueue).
 */
import { waitUntil } from '@vercel/functions';
import { detectTraineeActivityEvents } from '@/lib/coachAlertDetector';
import { enqueueCoachAlerts, setCoachNotifierForTests } from '@/lib/coachAlertQueue';
import type { TraineeProfile } from '@/types/nutrition';

export { setCoachNotifierForTests };

/** Fire-and-forget: never throws, never delays or fails the write that already succeeded. */
export function notifyCoachesOfAgentWrite(prev: TraineeProfile | null | undefined, next: TraineeProfile | null | undefined): void {
  try {
    if (!prev || !next) return;
    const events = detectTraineeActivityEvents(prev, next);
    if (events.length === 0) return;
    const task = enqueueCoachAlerts({ trainee: next, events, source: 'mcp' }).catch(() => {});
    try {
      waitUntil(task);
    } catch {
      // outside Vercel waitUntil is unavailable; the promise still runs
    }
  } catch (e) {
    console.warn('[mcpCoachNotify] failed', e);
  }
}
