/**
 * Coach alerts for agent (MCP) writes. The app alerts subscribed coaches when a trainee logs a meal, weight, workout,
 * cardio or enough water (coachAlertDetector). Agent writes go through updateTraineeAtomic directly, so they must raise
 * the same alerts, otherwise the coach is blind to what the agent logged.
 */
import { waitUntil } from '@vercel/functions';
import { detectTraineeActivityEvents } from '@/lib/coachAlertDetector';
import { notifySubscribedCoachesForEvents } from '@/lib/coachAlertEngine';
import type { TraineeProfile } from '@/types/nutrition';

type Notifier = (params: { trainee: TraineeProfile; events: ReturnType<typeof detectTraineeActivityEvents> }) => Promise<void>;

let notifier: Notifier = (p) => notifySubscribedCoachesForEvents(p);

/** Tests replace the sender so no push is attempted. */
export function setCoachNotifierForTests(fn: Notifier | null): void {
  notifier = fn ?? ((p) => notifySubscribedCoachesForEvents(p));
}

/** Fire-and-forget: never throws, never delays or fails the write that already succeeded. */
export function notifyCoachesOfAgentWrite(prev: TraineeProfile | null | undefined, next: TraineeProfile | null | undefined): void {
  try {
    if (!prev || !next) return;
    const events = detectTraineeActivityEvents(prev, next);
    if (events.length === 0) return;
    const task = notifier({ trainee: next, events }).catch(() => {});
    try {
      waitUntil(task);
    } catch {
      // outside Vercel waitUntil is unavailable; the promise still runs
    }
  } catch (e) {
    console.warn('[mcpCoachNotify] failed', e);
    // alerting is best effort
  }
}
