/**
 * Remembers, for a short time, what the trainee chose when a coach edit conflicted with a save of the same
 * meal, so the same meal does not ask again for the next save / queued item of that session.
 */
export type CoachConflictChoice = 'keep_mine' | 'take_theirs';

const TTL_MS = 2 * 60 * 1000;
const decisions = new Map<string, { choice: CoachConflictChoice; at: number }>();

/** One decision covers one meal AND one specific coach event: a newer coach edit asks again. */
export const coachConflictKey = (
  traineeId: string,
  date: string,
  mealSlotId: string,
  coachEventId: string
): string => `${traineeId}:${date}:${mealSlotId}#${coachEventId}`;

const STORAGE_KEY = 'spot_conflict_choices_v1';

function readStored(): Record<string, { choice: CoachConflictChoice; at: number }> {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return {};
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStored(now: number): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const live: Record<string, { choice: CoachConflictChoice; at: number }> = {};
    decisions.forEach((v, k) => {
      if (now - v.at <= TTL_MS) live[k] = v;
    });
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(live));
  } catch {
    // storage unavailable (private mode / quota): the in-memory copy still works
  }
}

export function rememberCoachConflictChoice(key: string, choice: CoachConflictChoice, now = Date.now()): void {
  decisions.set(key, { choice, at: now });
  writeStored(now);
  if (decisions.size > 50) {
    for (const [k, v] of Array.from(decisions.entries())) {
      if (now - v.at > TTL_MS) decisions.delete(k);
    }
  }
}

export function recentCoachConflictChoice(key: string, now = Date.now()): CoachConflictChoice | undefined {
  let hit = decisions.get(key);
  if (!hit) {
    const stored = readStored()[key]; // e.g. after a reload
    if (stored && (stored.choice === 'keep_mine' || stored.choice === 'take_theirs') && Number.isFinite(stored.at)) {
      decisions.set(key, stored);
      hit = stored;
    }
  }
  if (!hit) return undefined;
  if (now - hit.at > TTL_MS) {
    decisions.delete(key);
    return undefined;
  }
  return hit.choice;
}

export function clearCoachConflictChoicesForTests(): void {
  decisions.clear();
  try {
    if (typeof window !== 'undefined') window.sessionStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/** Simulates a page reload in tests: the in-memory map is gone, session storage is not. */
export function forgetMemoryOnlyForTests(): void {
  decisions.clear();
}
