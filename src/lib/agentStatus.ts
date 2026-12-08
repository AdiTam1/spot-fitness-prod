/**
 * Single in-page save-state signal, for screen readers and for agents/tests that drive the UI like a user.
 *
 * It reports whether the app is still sending something (queued edits, AI meal jobs), whether the last thing
 * finished, or whether something failed. It carries no user data: only a state word and a count. It does NOT
 * hide anything from anyone: the same text is read aloud by assistive technology. Real protection stays in
 * authentication and server-side checks.
 */
import { isAiJobActivelyProcessing } from '@/lib/aiJobs';
import type { PendingAiMealJob } from '@/types/nutrition';

export type AgentState = 'idle' | 'saving' | 'saved' | 'failed';

export interface AgentStateInput {
  /** Edits waiting in the offline queue (water, weight, sleep, steps, meal saves, ...). */
  outboxPending: number;
  /** Edits the queue gave up on (dead letters). */
  outboxDead: number;
  /** AI meal jobs still running. */
  aiProcessing: number;
  /** AI meal jobs that failed and were not dismissed. */
  aiFailed: number;
  /** True for a short time after work finished with no failure. */
  recentlyFinished: boolean;
}

/** Failure beats progress, progress beats "saved". */
export function deriveAgentState(i: AgentStateInput): AgentState {
  if (i.outboxDead > 0 || i.aiFailed > 0) return 'failed';
  if (i.outboxPending > 0 || i.aiProcessing > 0) return 'saving';
  return i.recentlyFinished ? 'saved' : 'idle';
}

/** User-facing Hebrew text of the live region (also what a screen reader announces). */
export const AGENT_STATE_TEXT_HE: Record<AgentState, string> = {
  idle: '',
  saving: 'שומר…',
  saved: 'נשמר',
  failed: 'השמירה נכשלה',
};

/** How long "saved" stays visible in the page after the last piece of work finished. */
export const AGENT_SAVED_HOLD_MS = 5000;

/** Counts the AI meal jobs the status region cares about. Completed jobs count only until the user dismisses them. */
export function countAgentJobs(
  jobs: PendingAiMealJob[],
  nowMs: number = Date.now()
): { processing: number; failed: number; completed: number } {
  let processing = 0;
  let failed = 0;
  let completed = 0;
  for (const j of jobs) {
    if (isAiJobActivelyProcessing(j, nowMs)) processing++;
    else if (j.status === 'failed' && !j.acknowledged) failed++;
    else if (j.status === 'completed') completed++;
  }
  return { processing, failed, completed };
}
