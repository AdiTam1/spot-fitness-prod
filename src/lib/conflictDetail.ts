import type { LoggedFoodItem, LoggedMealEntry, MealHistoryEntry } from '@/types/nutrition';
import { computeMealItemChanges } from './mealHistory';

/**
 * Compact, display-only view of a meal for the conflict dialog. It travels in the 412 answer (only on a
 * conflict) and is also kept locally next to queued offline items, so it stays small: no photos, no history blobs.
 */
export interface ConflictItemLite {
  id: string;
  name: string;
  grams: number;
  quantity?: number;
  unitLabel?: string;
  itemTime?: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface ConflictChangeLite {
  /** Item id when known (items can share a name). */
  id?: string;
  name: string;
  kind: 'added' | 'updated' | 'removed';
  summary: string;
  prevSummary?: string;
}

export interface ConflictEventLite {
  id: string;
  timestamp: string;
  actorName: string;
  actorRole: string;
  kind: string;
  summary: string;
  changes: ConflictChangeLite[];
}

/** What the server sends with the 412: the current stored version and the other side's events the client has not seen. */
export interface ConflictFeedbackLite {
  text: string;
  author?: string;
  at?: string;
}

export interface ConflictServerDetail {
  mealTime?: string;
  /** The coach's written feedback on the meal, which a trainee save can never replace but should see. */
  feedback?: ConflictFeedbackLite;
  items: ConflictItemLite[];
  updatedAt?: string;
  events: ConflictEventLite[];
}

/** Everything the dialog shows. */
export interface ConflictDialogDetail {
  mealName?: string;
  date: string;
  /** Version the user last saw (before anyone's edit). Absent when it is unknown (e.g. a very old queued item). */
  base?: { items: ConflictItemLite[]; mealTime?: string };
  mine: { items: ConflictItemLite[]; mealTime?: string; editedAt?: string };
  theirs: { items: ConflictItemLite[]; mealTime?: string; updatedAt?: string; feedback?: ConflictFeedbackLite };
  /** The other side's edits since the user's version, newest first, with who / when / what. */
  events: ConflictEventLite[];
  /** The user's own changes against `base`. */
  mineChanges: ConflictChangeLite[];
  /** The other side's changes against `base` (used when the events carry no per-item detail). */
  theirsChanges: ConflictChangeLite[];
}

const MAX_ITEMS = 60;
const MAX_EVENTS = 8;
const MAX_CHANGES = 14;
const NON_CONTENT = new Set(['ai_failed', 'conflict_discard']);
const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function toLiteItems(items: LoggedFoodItem[] | undefined): ConflictItemLite[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((i) => i && typeof i === 'object')
    .slice(0, MAX_ITEMS)
    .map((i) => ({
      id: String(i.id ?? ''),
      name: String(i.name ?? '').slice(0, 120),
      grams: n(i.grams),
      ...(i.quantity !== undefined ? { quantity: n(i.quantity) } : {}),
      ...(i.unitLabel ? { unitLabel: String(i.unitLabel).slice(0, 60) } : {}),
      ...(i.itemTime ? { itemTime: String(i.itemTime).slice(0, 10) } : {}),
      calories: Math.round(n(i.macros?.calories)),
      protein: Math.round(n(i.macros?.protein) * 10) / 10,
      carbs: Math.round(n(i.macros?.carbs) * 10) / 10,
      fat: Math.round(n(i.macros?.fat) * 10) / 10,
    }));
}

/** Lite items back to the shape computeMealItemChanges understands (display diffs only). */
export function liteToFood(it: ConflictItemLite): LoggedFoodItem {
  return {
    id: it.id,
    name: it.name,
    grams: it.grams,
    ...(it.quantity !== undefined ? { quantity: it.quantity } : {}),
    ...(it.unitLabel ? { unitLabel: it.unitLabel } : {}),
    ...(it.itemTime ? { itemTime: it.itemTime } : {}),
    macros: { calories: it.calories, protein: it.protein, carbs: it.carbs, fat: it.fat },
  } as unknown as LoggedFoodItem;
}

export function diffLite(base: ConflictItemLite[], next: ConflictItemLite[]): ConflictChangeLite[] {
  return computeMealItemChanges(base.map(liteToFood), next.map(liteToFood))
    .slice(0, MAX_CHANGES)
    .map((c) => ({
      id: c.itemId,
      name: c.name,
      kind: c.changeKind,
      summary: c.summary,
      ...(c.prevSummary ? { prevSummary: c.prevSummary } : {}),
    }));
}

/**
 * Server side: the stored meal and the other side's events the client has not seen.
 * `viewer` is the side that is saving: a trainee is told about coach/admin events, a coach about trainee events.
 */
export function buildServerConflictDetail(
  stored: LoggedMealEntry | undefined,
  clientHistory: MealHistoryEntry[] | undefined,
  viewer: 'trainee' | 'coach' | 'staff' | 'own_device',
  selfId = '',
  deviceId = ''
): ConflictServerDetail {
  const seen = new Set((Array.isArray(clientHistory) ? clientHistory : []).map((e) => e?.id));
  const events = (stored?.history || [])
    .filter((e) => e && !seen.has(e.id) && !NON_CONTENT.has(e.kind))
    .filter((e) =>
      viewer === 'trainee'
        ? e.actorRole !== 'trainee'
        : viewer === 'coach'
        ? e.actorRole === 'trainee'
        : viewer === 'own_device'
        ? e.actorId === selfId && Boolean(e.deviceId) && e.deviceId !== deviceId
        : e.actorRole !== 'trainee' && e.actorId !== selfId
    )
    .slice(0, MAX_EVENTS)
    .map<ConflictEventLite>((e) => ({
      id: e.id,
      timestamp: e.timestamp,
      actorName: String(e.actorName || '').slice(0, 80),
      actorRole: e.actorRole,
      kind: e.kind,
      summary: String(e.summary || '').slice(0, 240),
      changes: (e.itemChanges || []).slice(0, MAX_CHANGES).map((c) => ({
        id: c.itemId,
        name: String(c.name || '').slice(0, 120),
        kind: c.changeKind,
        summary: String(c.summary || '').slice(0, 160),
        ...(c.prevSummary ? { prevSummary: String(c.prevSummary).slice(0, 160) } : {}),
      })),
    }));
  const feedbackText = String(stored?.coachFeedback || '').trim();
  return {
    mealTime: stored?.mealTime,
    ...(feedbackText
      ? {
          feedback: {
            text: feedbackText.slice(0, 600),
            ...(stored?.coachFeedbackAuthor ? { author: String(stored.coachFeedbackAuthor).slice(0, 80) } : {}),
            ...(stored?.coachFeedbackAt ? { at: String(stored.coachFeedbackAt).slice(0, 40) } : {}),
          },
        }
      : {}),
    items: toLiteItems(stored?.items),
    updatedAt: stored?.updatedAt,
    events,
  };
}

/** Client side: combine what the 412 returned with what this device knows (the user's version and the version it started from). */
export function buildConflictDialogDetail(params: {
  mealName?: string;
  date: string;
  baseMeal?: { items?: LoggedFoodItem[]; mealTime?: string } | null;
  baseLite?: { items: ConflictItemLite[]; mealTime?: string } | null;
  mineItems: LoggedFoodItem[] | ConflictItemLite[];
  mineMealTime?: string;
  mineEditedAt?: string;
  server?: ConflictServerDetail | null;
}): ConflictDialogDetail {
  const asLite = (items: LoggedFoodItem[] | ConflictItemLite[]): ConflictItemLite[] =>
    (items as unknown[]).length > 0 && 'calories' in (items[0] as object)
      ? (items as ConflictItemLite[])
      : toLiteItems(items as LoggedFoodItem[]);
  const mine = asLite(params.mineItems);
  const base = params.baseLite
    ? params.baseLite
    : params.baseMeal
    ? { items: toLiteItems(params.baseMeal.items), mealTime: params.baseMeal.mealTime }
    : undefined;
  const theirs = params.server?.items ?? [];
  return {
    mealName: params.mealName,
    date: params.date,
    base,
    mine: { items: mine, mealTime: params.mineMealTime, editedAt: params.mineEditedAt },
    theirs: {
      items: theirs,
      mealTime: params.server?.mealTime,
      updatedAt: params.server?.updatedAt,
      ...(params.server?.feedback ? { feedback: params.server.feedback } : {}),
    },
    events: params.server?.events ?? [],
    mineChanges: base ? diffLite(base.items, mine) : [],
    theirsChanges: base ? diffLite(base.items, theirs) : [],
  };
}

export function sumLite(items: ConflictItemLite[]): { calories: number; protein: number; carbs: number; fat: number } {
  const t = items.reduce(
    (a, i) => ({ calories: a.calories + i.calories, protein: a.protein + i.protein, carbs: a.carbs + i.carbs, fat: a.fat + i.fat }),
    { calories: 0, protein: 0, carbs: 0, fat: 0 }
  );
  return {
    calories: Math.round(t.calories),
    protein: Math.round(t.protein * 10) / 10,
    carbs: Math.round(t.carbs * 10) / 10,
    fat: Math.round(t.fat * 10) / 10,
  };
}
