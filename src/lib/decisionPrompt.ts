/**
 * Promise-based "the other side changed this meal" decision, shown by <ConflictDecisionHost />.
 *
 * It is a plain module-level store so non-React code (the save path, the offline-queue flush) can `await` the
 * user's answer. Rules that make it safe to leave the app at any moment:
 *  - nothing is shown (and nothing is decided) while the app is not visible: the caller gets 'defer' and keeps the
 *    change queued, the question is asked again when the user is back;
 *  - a question still open when the app has been hidden for HIDDEN_DEFER_MS is withdrawn the same way ('defer'),
 *    so an unattended dialog can never block the save queue forever;
 *  - the same question (same key) asked twice shares one dialog and one answer;
 *  - without a mounted host (or while the forced-update gate covers the app) nobody can answer, so requests
 *    resolve 'defer' instead of hanging.
 */
import { isBlockedByGate } from './backGuard';
import type { ConflictDialogDetail } from './conflictDetail';

export type DecisionChoice = 'keep_mine' | 'take_theirs';
export type DecisionResult = DecisionChoice | 'defer';

export interface DecisionRequest {
  id: number;
  /** Identity of the question (meal + the other side's edit): equal keys share one dialog. */
  key: string;
  editor: 'coach' | 'trainee' | 'other_coach' | 'own_device';
  mealLabel?: string;
  /** Everything the dialog shows (both versions, who changed what and when). */
  detail?: ConflictDialogDetail;
}

export interface DecisionSnapshot {
  current: DecisionRequest | null;
  /** Questions queued behind the visible one. */
  waiting: number;
}

export const HIDDEN_DEFER_MS = 5 * 60 * 1000;

interface Pending {
  req: DecisionRequest;
  promise: Promise<DecisionResult>;
  resolve: (r: DecisionResult) => void;
}

const defaultEnv = {
  isVisible: (): boolean => typeof document !== 'undefined' && document.visibilityState === 'visible',
  isGateUp: (): boolean => isBlockedByGate(),
  now: (): number => Date.now(),
  setTimer: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimer: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>),
};
let env = { ...defaultEnv };

const EMPTY: DecisionSnapshot = { current: null, waiting: 0 };
let queue: Pending[] = [];
let snapshot: DecisionSnapshot = EMPTY;
let seq = 0;
let hostCount = 0;
let hiddenAt: number | null = null;
let hiddenTimer: unknown = null;
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = queue.length === 0 ? EMPTY : { current: queue[0].req, waiting: queue.length - 1 };
  Array.from(listeners).forEach((l) => l());
}

export function subscribeDecisions(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getDecisionSnapshot(): DecisionSnapshot {
  return snapshot;
}

export function getServerDecisionSnapshot(): DecisionSnapshot {
  return EMPTY;
}

/** Withdraws every open question; the callers keep their change queued and ask again later. */
export function deferAllDecisions(): number {
  const all = queue;
  queue = [];
  all.forEach((p) => p.resolve('defer'));
  publish();
  return all.length;
}

export function requestDecision(input: {
  key: string;
  editor: 'coach' | 'trainee' | 'other_coach' | 'own_device';
  mealLabel?: string;
  detail?: ConflictDialogDetail;
}): Promise<DecisionResult> {
  // not visible / no host / the forced-update gate owns the screen: nobody could answer, keep the change queued
  if (hostCount === 0 || !env.isVisible() || env.isGateUp()) return Promise.resolve('defer');
  const existing = queue.find((p) => p.req.key === input.key);
  if (existing) return existing.promise;
  let resolve!: (r: DecisionResult) => void;
  const promise = new Promise<DecisionResult>((r) => {
    resolve = r;
  });
  queue.push({ req: { id: ++seq, ...input }, promise, resolve });
  publish();
  return promise;
}

/** Called by the dialog buttons. Only the question currently on screen can be answered. */
export function answerDecision(id: number, choice: DecisionChoice): boolean {
  const head = queue[0];
  if (!head || head.req.id !== id) return false;
  if (choice !== 'keep_mine' && choice !== 'take_theirs') return false;
  queue.shift();
  head.resolve(choice);
  publish();
  return true;
}

/** Wire document visibility into the store (the host does this). */
export function notifyVisibility(visible: boolean): void {
  if (visible) {
    if (hiddenTimer !== null) {
      env.clearTimer(hiddenTimer);
      hiddenTimer = null;
    }
    // timers can be frozen while hidden: check the elapsed time as well
    if (hiddenAt !== null && env.now() - hiddenAt >= HIDDEN_DEFER_MS) deferAllDecisions();
    hiddenAt = null;
    return;
  }
  if (hiddenAt !== null) return;
  hiddenAt = env.now();
  hiddenTimer = env.setTimer(() => {
    hiddenTimer = null;
    if (hiddenAt !== null) deferAllDecisions();
  }, HIDDEN_DEFER_MS);
}

/** A host is mounted and able to show / answer questions. Returns the unregister function. */
export function registerDecisionHost(): () => void {
  hostCount += 1;
  return () => {
    hostCount = Math.max(0, hostCount - 1);
    if (hostCount === 0) deferAllDecisions();
  };
}

export function __setDecisionEnvForTests(partial: Partial<typeof defaultEnv>): void {
  env = { ...env, ...partial };
}

export function __resetDecisionsForTests(): void {
  queue.forEach((p) => p.resolve('defer'));
  queue = [];
  snapshot = EMPTY;
  hostCount = 0;
  hiddenAt = null;
  if (hiddenTimer !== null) env.clearTimer(hiddenTimer);
  hiddenTimer = null;
  env = { ...defaultEnv };
  listeners.clear();
}
