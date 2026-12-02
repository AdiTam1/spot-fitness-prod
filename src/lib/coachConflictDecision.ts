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

export function rememberCoachConflictChoice(key: string, choice: CoachConflictChoice, now = Date.now()): void {
  decisions.set(key, { choice, at: now });
  if (decisions.size > 50) {
    for (const [k, v] of Array.from(decisions.entries())) {
      if (now - v.at > TTL_MS) decisions.delete(k);
    }
  }
}

export function recentCoachConflictChoice(key: string, now = Date.now()): CoachConflictChoice | undefined {
  const hit = decisions.get(key);
  if (!hit) return undefined;
  if (now - hit.at > TTL_MS) {
    decisions.delete(key);
    return undefined;
  }
  return hit.choice;
}

export function clearCoachConflictChoicesForTests(): void {
  decisions.clear();
}
