import type { MealHistoryEntry } from '@/types/nutrition';

export const MAX_MEAL_HISTORY_ENTRIES_MERGED = 45;

/** Kinds only the server (or a coach session) writes: never accepted as NEW events from a trainee client. */
const SERVER_ONLY_KINDS = new Set<string>([
  'coach_edit',
  'coach_ai',
  'coach_feedback',
  'rollback_snapshot',
  'restore_deleted',
]);
/** A new client event dated further ahead than this is rejected (it would push real events out of the 45-event cap). */
const MAX_FUTURE_EVENT_MS = 24 * 60 * 60 * 1000;

function isUsableEvent(ev: unknown): ev is MealHistoryEntry {
  const e = ev as Partial<MealHistoryEntry> | null | undefined;
  return Boolean(
    e &&
      typeof e.id === 'string' &&
      e.id.length > 0 &&
      e.id.length <= 120 &&
      typeof e.timestamp === 'string' &&
      typeof e.kind === 'string'
  );
}

/**
 * Merges the server's stored history with the client's copy.
 * History events are immutable once written, so on an id collision the SERVER copy wins
 * (a client can neither rewrite a stored event nor resurrect an older version of it).
 */
export function mergeHistoryLists(
  serverHist?: MealHistoryEntry[],
  clientHist?: MealHistoryEntry[]
): MealHistoryEntry[] | undefined {
  const sList = Array.isArray(serverHist) ? serverHist : [];
  const cList = Array.isArray(clientHist) ? clientHist : [];
  if (sList.length === 0 && cList.length === 0) return undefined;
  const byId = new Map<string, MealHistoryEntry>();
  for (const ev of [...sList, ...cList]) {
    if (ev && ev.id && !byId.has(ev.id)) {
      byId.set(ev.id, ev);
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
    .slice(0, MAX_MEAL_HISTORY_ENTRIES_MERGED);
}

/**
 * Client-supplied history of a TRAINEE session. Events that already exist on the server are kept as
 * is (the merge prefers the server copy anyway). Events that are new are accepted only when
 * well-formed and not coach-only kinds, and are attributed to the authenticated trainee
 * (a trainee must not be able to plant events that look like coach edits).
 */
export function sanitizeTraineeClientHistory(
  clientHist: MealHistoryEntry[] | undefined,
  serverHist: MealHistoryEntry[] | undefined,
  actor: { id: string; name: string }
): MealHistoryEntry[] | undefined {
  if (!Array.isArray(clientHist)) return clientHist;
  const known = new Set((Array.isArray(serverHist) ? serverHist : []).map((e) => e?.id));
  const out: MealHistoryEntry[] = [];
  for (const ev of clientHist) {
    if (!isUsableEvent(ev)) continue;
    if (known.has(ev.id)) {
      out.push(ev);
      continue;
    }
    if (SERVER_ONLY_KINDS.has(ev.kind)) continue;
    const ts = Date.parse(ev.timestamp);
    if (!Number.isFinite(ts) || ts > Date.now() + MAX_FUTURE_EVENT_MS) continue;
    out.push({ ...ev, actorRole: 'trainee', actorId: actor.id, actorName: actor.name });
  }
  return out;
}
