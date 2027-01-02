import type { MealHistoryEntry } from '@/types/nutrition';

export const MAX_MEAL_HISTORY_ENTRIES_MERGED = 45;

/**
 * The only kinds a trainee client ever creates (page.tsx `appendMealHistoryEntry`). AI, coach, restore and
 * rollback events are written by the server, so a NEW event of any other kind from a trainee is rejected.
 */
const TRAINEE_CLIENT_KINDS = new Set<string>(['manual_add', 'manual_edit', 'manual_remove']);
/** A new client event dated further ahead than this is rejected (a fast device clock would otherwise stay "newest" and hide later conflicts). */
const MAX_FUTURE_EVENT_MS = 10 * 60 * 1000;

/** Events that record an attempt but change nothing in the meal must never raise a stale-save conflict. */
export const NON_CONTENT_KINDS: ReadonlySet<string> = new Set(['ai_failed', 'conflict_discard', 'details_edit', 'baseline']);

/**
 * The event holds a version the meal really had. Conflict events hold the version that was NOT kept, so they say
 * nothing about what a client last saw.
 */
export function isMealStateSnapshot(ev: MealHistoryEntry | null | undefined): boolean {
  return Boolean(ev && Array.isArray(ev.itemsSnapshot) && ev.kind !== 'conflict_override' && ev.kind !== 'conflict_discard');
}

export interface MealRollbackResult {
  error?: string;
  /** set when the rollback can be undone: its event, and the version the meal was at before it */
  rollback?: { id: string; undoEntryId: string };
}

export function mealRollbackResult(historyAfter: MealHistoryEntry[] | undefined): MealRollbackResult {
  const [head, ...older] = historyAfter || [];
  const undoEntryId = older.find(isMealStateSnapshot)?.id;
  return head?.kind === 'rollback_snapshot' && undoEntryId ? { rollback: { id: head.id, undoEntryId } } : {};
}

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
  actor: { id: string; name: string; deviceId?: string }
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
    if (!TRAINEE_CLIENT_KINDS.has(ev.kind)) continue;
    const ts = Date.parse(ev.timestamp);
    if (!Number.isFinite(ts) || ts > Date.now() + MAX_FUTURE_EVENT_MS) continue;
    // a new event is stamped with the sending install (whatever the client wrote there)
    const deviceOk = (ev.deviceId || '') === (actor.deviceId || '');
    const alreadyAttributed =
      ev.actorRole === 'trainee' && ev.actorId === actor.id && ev.actorName === actor.name && deviceOk;
    if (alreadyAttributed) {
      out.push(ev);
    } else {
      const { deviceId: _clientDevice, ...rest } = ev;
      void _clientDevice;
      out.push({
        ...rest,
        actorRole: 'trainee',
        actorId: actor.id,
        actorName: actor.name,
        ...(actor.deviceId ? { deviceId: actor.deviceId } : {}),
      });
    }
  }
  return out;
}

/**
 * Id of the newest history event written by someone other than the trainee (coach/admin edit, feedback,
 * AI run or rollback by a coach), by timestamp. `''` when there is none.
 */
export function newestNonTraineeEventId(history: MealHistoryEntry[] | undefined): string {
  if (!Array.isArray(history)) return '';
  let best: MealHistoryEntry | undefined;
  let bestTs = -Infinity;
  for (const e of history) {
    if (!e || typeof e.id !== 'string' || e.actorRole === 'trainee' || NON_CONTENT_KINDS.has(e.kind)) continue;
    const ts = Date.parse(e.timestamp || '');
    const rank = Number.isFinite(ts) ? ts : -1;
    // by time, not array position (the server re-sorts by timestamp); the first of equal times wins
    if (!best || rank > bestTs) {
      best = e;
      bestTs = rank;
    }
  }
  return best ? best.id : '';
}

/** Id of the newest history event written BY the trainee (by timestamp). `''` when there is none. */
export function newestTraineeEventId(history: MealHistoryEntry[] | undefined): string {
  if (!Array.isArray(history)) return '';
  let best: MealHistoryEntry | undefined;
  let bestTs = -Infinity;
  for (const e of history) {
    if (!e || typeof e.id !== 'string' || e.actorRole !== 'trainee' || NON_CONTENT_KINDS.has(e.kind)) continue;
    const ts = Date.parse(e.timestamp || '');
    const rank = Number.isFinite(ts) ? ts : -1;
    if (!best || rank > bestTs) {
      best = e;
      bestTs = rank;
    }
  }
  return best ? best.id : '';
}

/**
 * What a client sends with `upsert-meal-slot` so the server can detect that someone else changed the meal
 * after the client last saw it: a trainee client sends the newest coach/admin event id it knows, a coach/admin
 * client the newest trainee event id. `undefined` = the client has no history for this meal, so no check.
 */
/** Id of the newest content event written by a coach/admin OTHER than `selfId` (by timestamp). `''` when none. */
export function newestOtherStaffEventId(history: MealHistoryEntry[] | undefined, selfId: string): string {
  if (!Array.isArray(history)) return '';
  let best: MealHistoryEntry | undefined;
  let bestTs = -Infinity;
  for (const e of history) {
    if (!e || typeof e.id !== 'string' || e.actorRole === 'trainee' || e.actorId === selfId || NON_CONTENT_KINDS.has(e.kind)) continue;
    const ts = Date.parse(e.timestamp || '');
    const rank = Number.isFinite(ts) ? ts : -1;
    if (!best || rank > bestTs) {
      best = e;
      bestTs = rank;
    }
  }
  return best ? best.id : '';
}

/**
 * Id of the newest content event the same user (`selfId`) wrote from ANOTHER install than `deviceId`: their other
 * phone/computer, or an MCP agent. Events without a device id (before this was recorded, server-side AI results)
 * are not counted: nobody can tell which device wrote them. `''` when there is none.
 */
export function newestOwnOtherDeviceEventId(
  history: MealHistoryEntry[] | undefined,
  selfId: string,
  deviceId: string
): string {
  if (!Array.isArray(history) || !selfId || !deviceId) return '';
  let best: MealHistoryEntry | undefined;
  let bestTs = -Infinity;
  for (const e of history) {
    if (
      !e ||
      typeof e.id !== 'string' ||
      e.actorId !== selfId ||
      !e.deviceId ||
      e.deviceId === deviceId ||
      NON_CONTENT_KINDS.has(e.kind)
    ) continue;
    const ts = Date.parse(e.timestamp || '');
    const rank = Number.isFinite(ts) ? ts : -1;
    if (!best || rank > bestTs) {
      best = e;
      bestTs = rank;
    }
  }
  return best ? best.id : '';
}

export function knownOwnOtherDeviceEventIdForSave(
  meal: { history?: MealHistoryEntry[] } | undefined,
  selfId: string,
  deviceId: string
): string | undefined {
  return Array.isArray(meal?.history) ? newestOwnOtherDeviceEventId(meal!.history, selfId, deviceId) : undefined;
}

export function knownOtherStaffEventIdForSave(
  meal: { history?: MealHistoryEntry[] } | undefined,
  selfId: string
): string | undefined {
  return Array.isArray(meal?.history) ? newestOtherStaffEventId(meal!.history, selfId) : undefined;
}

export function knownCoachEventIdForSave(meal: { history?: MealHistoryEntry[] } | undefined): string | undefined {
  return Array.isArray(meal?.history) ? newestNonTraineeEventId(meal!.history) : undefined;
}

export function knownTraineeEventIdForSave(meal: { history?: MealHistoryEntry[] } | undefined): string | undefined {
  return Array.isArray(meal?.history) ? newestTraineeEventId(meal!.history) : undefined;
}

/**
 * The conflict markers a client attaches to `upsert-meal-slot`, from the meal as it was BEFORE the edit.
 * - slot was empty -> id '' (nothing seen yet; any event on the server is news)
 * - meal exists but carries no history (slim roster copy) -> no marker: the client cannot know, so no check
 * - otherwise the newest event of the OTHER side(s) that the client holds. A trainee watches for coach/admin edits;
 *   a coach/admin watches for trainee edits AND for edits of another coach/admin.
 */
export type ConflictBaseField = 'baseCoachEventId' | 'baseTraineeEventId' | 'baseOtherStaffEventId' | 'baseOwnDeviceEventId';

export function conflictBasesForSave(
  actorRole: string,
  before: { history?: MealHistoryEntry[] } | undefined,
  selfId = '',
  deviceId = ''
): Array<{ field: ConflictBaseField; id: string }> {
  // the same user's other install (or their agent): checked for every role once the client has a device id
  const own: Array<{ field: ConflictBaseField; id: string }> = (() => {
    if (!deviceId || !selfId) return [];
    if (!before) return [{ field: 'baseOwnDeviceEventId', id: '' }];
    const id = knownOwnOtherDeviceEventIdForSave(before, selfId, deviceId);
    return id === undefined ? [] : [{ field: 'baseOwnDeviceEventId', id }];
  })();
  if (actorRole === 'trainee') {
    if (!before) return [{ field: 'baseCoachEventId', id: '' }, ...own];
    const id = knownCoachEventIdForSave(before);
    return [...(id === undefined ? [] : [{ field: 'baseCoachEventId' as const, id }]), ...own];
  }
  if (!before) {
    return [
      { field: 'baseTraineeEventId', id: '' },
      { field: 'baseOtherStaffEventId', id: '' },
      ...own,
    ];
  }
  const t = knownTraineeEventIdForSave(before);
  const o = knownOtherStaffEventIdForSave(before, selfId);
  return [
    ...(t === undefined ? [] : [{ field: 'baseTraineeEventId' as const, id: t }]),
    ...(o === undefined ? [] : [{ field: 'baseOtherStaffEventId' as const, id: o }]),
    ...own,
  ];
}

function isStaleAgainstEvents(
  serverId: string,
  serverHistory: MealHistoryEntry[] | undefined,
  knownEventId: unknown,
  clientHistory?: MealHistoryEntry[]
): boolean {
  if (typeof knownEventId !== 'string') return false; // legacy client: no check
  if (serverId === '' || serverId === knownEventId) return false;
  const client = Array.isArray(clientHistory) ? clientHistory : [];
  if (client.some((e) => e && e.id === serverId)) return false;
  const serverEvent = (serverHistory || []).find((e) => e && e.id === serverId);
  const serverTs = Date.parse(serverEvent?.timestamp || '');
  const clientTimes = client.map((e) => Date.parse(e?.timestamp || '')).filter((t) => Number.isFinite(t));
  // only a list that is AT the cap can have lost older events; a short list that lacks the event never saw it
  const atCap = client.length >= MAX_MEAL_HISTORY_ENTRIES_MERGED;
  if (atCap && Number.isFinite(serverTs) && clientTimes.length > 0 && serverTs < Math.min(...clientTimes)) return false;
  return true;
}

/**
 * True when the server meal has a coach/admin event the (trainee) client has not seen (stale save).
 * `knownCoachEventId` only has to be a string (it marks a client that can handle the conflict answer; legacy
 * clients omit it and are never blocked). Whether the event was really unseen is decided from the history the
 * client submitted: it counts as seen when its id is in that list, and as trimmed (not unseen) when it is older
 * than everything the client holds while its list is at the 45-event cap (the cap drops the oldest events first).
 * Without a submitted history (a save that did not touch it) the known id alone decides.
 */
export function isStaleAgainstCoachEdit(
  serverHistory: MealHistoryEntry[] | undefined,
  knownCoachEventId: unknown,
  clientHistory?: MealHistoryEntry[]
): boolean {
  return isStaleAgainstEvents(newestNonTraineeEventId(serverHistory), serverHistory, knownCoachEventId, clientHistory);
}

/** The same check in the other direction: a coach/admin client saving over a trainee change it has not seen. */
export function isStaleAgainstTraineeEdit(
  serverHistory: MealHistoryEntry[] | undefined,
  knownTraineeEventId: unknown,
  clientHistory?: MealHistoryEntry[]
): boolean {
  return isStaleAgainstEvents(newestTraineeEventId(serverHistory), serverHistory, knownTraineeEventId, clientHistory);
}

/** Any client saving over an edit the same user made on another install (or through an agent) that it has not seen. */
export function isStaleAgainstOwnOtherDevice(
  serverHistory: MealHistoryEntry[] | undefined,
  knownOwnDeviceEventId: unknown,
  clientHistory: MealHistoryEntry[] | undefined,
  selfId: string,
  deviceId: string
): boolean {
  if (!deviceId) return false;
  if (typeof knownOwnDeviceEventId !== 'string') return false; // legacy client: no check
  if (Array.isArray(clientHistory)) {
    // Every own other-device event the client has not seen counts, not just the "newest": event times come from
    // the devices' own clocks, so a device whose clock is behind would hide its edit behind an older one.
    const seen = new Set(clientHistory.map((e) => e?.id).filter(Boolean));
    if (knownOwnDeviceEventId) seen.add(knownOwnDeviceEventId);
    const clientTimes = clientHistory.map((e) => Date.parse(e?.timestamp || '')).filter((t) => Number.isFinite(t));
    const atCap = clientHistory.length >= MAX_MEAL_HISTORY_ENTRIES_MERGED;
    const oldestHeld = clientTimes.length > 0 ? Math.min(...clientTimes) : NaN;
    return (serverHistory || []).some((e) => {
      if (!e || typeof e.id !== 'string' || seen.has(e.id)) return false;
      if (e.actorId !== selfId || !e.deviceId || e.deviceId === deviceId || NON_CONTENT_KINDS.has(e.kind)) return false;
      // a list at the cap lost its oldest events: an event older than all it holds was trimmed, not unseen
      const ts = Date.parse(e.timestamp || '');
      if (atCap && Number.isFinite(ts) && Number.isFinite(oldestHeld) && ts < oldestHeld) return false;
      return true;
    });
  }
  return isStaleAgainstEvents(
    newestOwnOtherDeviceEventId(serverHistory, selfId, deviceId),
    serverHistory,
    knownOwnDeviceEventId,
    clientHistory
  );
}

/** A coach/admin client saving over an edit of ANOTHER coach/admin it has not seen. */
export function isStaleAgainstOtherStaffEdit(
  serverHistory: MealHistoryEntry[] | undefined,
  knownOtherStaffEventId: unknown,
  clientHistory: MealHistoryEntry[] | undefined,
  selfId: string
): boolean {
  return isStaleAgainstEvents(
    newestOtherStaffEventId(serverHistory, selfId),
    serverHistory,
    knownOtherStaffEventId,
    clientHistory
  );
}
