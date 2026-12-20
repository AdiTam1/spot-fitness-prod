import type {
  DayType,
  MacroTargets,
  MealTemplateSlot,
  NutritionTemplate,
  TraineeProfile,
} from '@/types/nutrition';

/**
 * Dated history of a trainee's nutrition targets (GAPS H54).
 *
 * The live plan (`workoutTemplate` / `restTemplate` / `enableWorkoutRestSplit` / `tolerancePercent`)
 * is the plan in force from the day after the last history entry's `until` onwards (or for every
 * day when there is no history). Each history entry is a compact snapshot of a plan that was in
 * force up to and including its `until` date, starting the day after the previous entry's `until`
 * (the oldest entry covers every earlier day). Entries are kept sorted by `until`, ascending.
 *
 * Only what decides a day's numbers and slot list is stored (slot id, name, time hint, targets,
 * split flag, tolerance), never recommendations or template metadata, so the history stays small.
 */

/** [slotId, name, calories, protein, carbs, fat, timeHint?] */
export type TargetSlotTuple = [string, string, number, number, number, number, string?];

export interface TargetVersion {
  /** Last date (YYYY-MM-DD, Israel calendar day) this plan was in force, inclusive. */
  until: string;
  /** Workout/rest split was on. */
  split?: boolean;
  /** Trainee-level tolerance percent. */
  tol: number;
  /** Workout (or single) plan slots. */
  w: TargetSlotTuple[];
  /** Rest plan slots, only when `split` and the trainee had a rest plan. */
  r?: TargetSlotTuple[];
  /** When this version was replaced (ISO timestamp). */
  at?: string;
}

/** Keeps the history bounded; the oldest entries go first (their days then use the next oldest). */
export const MAX_TARGET_VERSIONS = 40;

/** Effective-date bounds a coach may pick, relative to today. */
export const TARGET_EFFECTIVE_MAX_PAST_DAYS = 365;
export const TARGET_EFFECTIVE_MAX_FUTURE_DAYS = 60;

/** `'all'` = the new plan applies to the whole past too (history cleared). */
export type TargetEffectiveFrom = string | 'all';

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_KEY_RE.test(value)) return false;
  const d = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Today's calendar date in Israel (YYYY-MM-DD). */
export function israelTodayKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function shiftDateKey(key: string, deltaDays: number): string {
  const d = new Date(`${key}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Math.round(deltaDays));
  return d.toISOString().slice(0, 10);
}

type PlanFields = Pick<TraineeProfile, 'enableWorkoutRestSplit' | 'workoutTemplate' | 'restTemplate'> & {
  tolerancePercent?: number;
  targetHistory?: TargetVersion[];
  logs?: TraineeProfile['logs'];
};

/** Whether any day before `date` has a logged meal item (the old plan was actually used). */
function hasLoggedDayBefore(logs: TraineeProfile['logs'] | undefined, date: string): boolean {
  if (!logs || typeof logs !== 'object') return false;
  for (const [key, day] of Object.entries(logs)) {
    if (key >= date || !isDateKey(key) || !day || typeof day !== 'object') continue;
    const meals = (day as { meals?: Record<string, { items?: unknown[] }> }).meals;
    if (!meals || typeof meals !== 'object') continue;
    for (const m of Object.values(meals)) {
      if (m && Array.isArray(m.items) && m.items.length > 0) return true;
    }
  }
  return false;
}

const num = (v: unknown, digits = 1): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

function slotToTuple(s: MealTemplateSlot): TargetSlotTuple {
  const t = s.targets || ({} as MacroTargets);
  const tuple: TargetSlotTuple = [
    String(s.id || ''),
    String(s.name || '').slice(0, 60),
    num(t.calories, 0),
    num(t.protein),
    num(t.carbs),
    num(t.fat),
  ];
  if (s.timeHint) tuple.push(String(s.timeHint).slice(0, 5));
  return tuple;
}

function slotsOf(tpl: NutritionTemplate | undefined): TargetSlotTuple[] {
  return (Array.isArray(tpl?.meals) ? tpl!.meals : [])
    .filter((m) => m && typeof m.id === 'string' && m.id)
    .map(slotToTuple);
}

/** The snapshot of the live plan, as it would be stored in the history. */
export function snapshotLivePlan(t: PlanFields, until: string, atIso?: string): TargetVersion {
  const split = Boolean(t.enableWorkoutRestSplit);
  const v: TargetVersion = {
    until,
    tol: Math.round(Number(t.tolerancePercent) || 10),
    w: slotsOf(t.workoutTemplate),
  };
  if (split) {
    v.split = true;
    if (t.restTemplate) v.r = slotsOf(t.restTemplate);
  }
  if (atIso) v.at = atIso;
  return v;
}

/**
 * What decides a day's numbers: split flag, tolerance and each slot's id + targets
 * (names and time hints alone do not make a new version). Rest slots count only with the split on,
 * because otherwise the rest plan is never used.
 */
export function planTargetsSignature(t: PlanFields): string {
  const v = snapshotLivePlan(t, '');
  const sig = (slots: TargetSlotTuple[] | undefined) =>
    (slots || []).map((s) => `${s[0]}:${s[2]}/${s[3]}/${s[4]}/${s[5]}`).join('|');
  return `${v.split ? 1 : 0};${v.tol};${sig(v.w)};${v.split ? sig(v.r ?? v.w) : ''}`;
}

function hasAnyTarget(v: TargetVersion): boolean {
  const any = (slots: TargetSlotTuple[] | undefined) =>
    (slots || []).some((s) => s[2] > 0 || s[3] > 0 || s[4] > 0 || s[5] > 0);
  return any(v.w) || any(v.r);
}

export function sanitizeTargetHistory(raw: unknown): TargetVersion[] {
  if (!Array.isArray(raw)) return [];
  const tuple = (x: unknown): TargetSlotTuple | null => {
    if (!Array.isArray(x) || typeof x[0] !== 'string' || !x[0]) return null;
    const out: TargetSlotTuple = [
      x[0].slice(0, 80),
      String(x[1] ?? '').slice(0, 60),
      num(x[2], 0),
      num(x[3]),
      num(x[4]),
      num(x[5]),
    ];
    if (typeof x[6] === 'string' && x[6]) out.push(x[6].slice(0, 5));
    return out;
  };
  const list: TargetVersion[] = [];
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue;
    const o = e as Record<string, unknown>;
    if (!isDateKey(o.until) || !Array.isArray(o.w)) continue;
    const v: TargetVersion = {
      until: o.until,
      tol: Math.min(30, Math.max(1, Math.round(Number(o.tol) || 10))),
      w: (o.w as unknown[]).map(tuple).filter((s): s is TargetSlotTuple => Boolean(s)),
    };
    if (o.split === true) {
      v.split = true;
      if (Array.isArray(o.r)) {
        v.r = (o.r as unknown[]).map(tuple).filter((s): s is TargetSlotTuple => Boolean(s));
      }
    }
    if (typeof o.at === 'string') v.at = o.at.slice(0, 40);
    list.push(v);
  }
  list.sort((a, b) => (a.until < b.until ? -1 : a.until > b.until ? 1 : 0));
  // one entry per `until` (keep the last one written)
  const dedup: TargetVersion[] = [];
  for (const v of list) {
    if (dedup.length && dedup[dedup.length - 1].until === v.until) dedup[dedup.length - 1] = v;
    else dedup.push(v);
  }
  return dedup.slice(-MAX_TARGET_VERSIONS);
}

/**
 * Normalizes a coach's effective date. Returns today for anything missing or out of range.
 * `'all'` passes through.
 */
export function normalizeTargetEffectiveFrom(raw: unknown, today: string): TargetEffectiveFrom {
  if (raw === 'all') return 'all';
  if (!isDateKey(raw)) return today;
  const min = shiftDateKey(today, -TARGET_EFFECTIVE_MAX_PAST_DAYS);
  const max = shiftDateKey(today, TARGET_EFFECTIVE_MAX_FUTURE_DAYS);
  if (raw < min || raw > max) return today;
  return raw;
}

/**
 * Records the plan change `prev` -> `next` in `next.targetHistory`, effective from `effectiveFrom`
 * (default: today). Returns `next` itself when the targets did not change.
 *
 * Rules:
 * - Days before `effectiveFrom` keep the plan they had; days from it on get the new (live) plan.
 * - Entries that covered days from `effectiveFrom` on are dropped (the new plan replaces them); the
 *   entry that covered `effectiveFrom - 1` is cut to end there.
 * - A previous plan without any target (an empty placeholder), or the first plan when no day before
 *   `effectiveFrom` has a logged meal (e.g. a new trainee's default plan), is not kept: the new plan
 *   then also covers the days it would have covered.
 * - `'all'` clears the history: the new plan applies to every day.
 */
export function applyTargetHistory<T extends PlanFields>(
  prev: PlanFields,
  next: T,
  effectiveFrom: TargetEffectiveFrom | undefined,
  today: string,
  nowIso: string = new Date().toISOString()
): T {
  if (planTargetsSignature(prev) === planTargetsSignature(next)) return next;
  const from = effectiveFrom ?? today;
  if (from === 'all') {
    return prev.targetHistory && prev.targetHistory.length > 0 ? { ...next, targetHistory: [] } : next;
  }
  const dayBefore = shiftDateKey(from, -1);
  const history = sanitizeTargetHistory(prev.targetHistory);
  const kept: TargetVersion[] = [];
  let coveredDayBefore = false;
  for (const v of history) {
    if (v.until <= dayBefore) {
      kept.push(v);
      if (v.until === dayBefore) coveredDayBefore = true;
      continue;
    }
    // first entry ending after `dayBefore`: it covers `dayBefore` unless it starts after it
    const startsAfter = kept.length > 0 && kept[kept.length - 1].until >= dayBefore;
    if (!coveredDayBefore && !startsAfter) {
      kept.push({ ...v, until: dayBefore });
      coveredDayBefore = true;
    }
    break;
  }
  if (!coveredDayBefore) {
    // `dayBefore` was under the live plan: keep that plan up to it, unless it is the first plan and no
    // day before `from` has a logged meal (e.g. a new trainee's default plan replaced before the first
    // log). A coach's dated plan stays even over empty days.
    const snap = snapshotLivePlan(prev, dayBefore, nowIso);
    const used = kept.length > 0 || hasLoggedDayBefore(prev.logs, from);
    if (hasAnyTarget(snap) && used) kept.push(snap);
  }
  const trimmed = kept.slice(-MAX_TARGET_VERSIONS);
  if (trimmed.length === 0 && history.length === 0) return next;
  return { ...next, targetHistory: trimmed };
}

/** The first day the live plan is in force ('' = every day). */
export function livePlanStartDate(t: Pick<PlanFields, 'targetHistory'>): string {
  const h = Array.isArray(t.targetHistory) ? t.targetHistory : [];
  if (h.length === 0) return '';
  const last = h[h.length - 1];
  return isDateKey(last?.until) ? shiftDateKey(last.until, 1) : '';
}

/** The history entry in force on `date`, or null when the live plan is. */
export function targetVersionForDate(
  t: Pick<PlanFields, 'targetHistory'>,
  date: string | undefined
): TargetVersion | null {
  if (!date || !isDateKey(date)) return null;
  const h = Array.isArray(t.targetHistory) ? t.targetHistory : [];
  for (const v of h) {
    if (v && typeof v.until === 'string' && v.until >= date) return v;
  }
  return null;
}

function templateFromVersion(
  slots: TargetSlotTuple[],
  live: NutritionTemplate | undefined,
  dayType: DayType,
  tol: number
): NutritionTemplate {
  const liveById = new Map((live?.meals || []).map((m) => [m.id, m]));
  return {
    id: live?.id || `history-${dayType}`,
    name: live?.name || '',
    description: live?.description || '',
    dayType,
    tolerancePercent: live?.tolerancePercent ?? tol,
    ...(live?.ownerCoachId ? { ownerCoachId: live.ownerCoachId } : {}),
    meals: slots.map((s) => {
      const liveSlot = liveById.get(s[0]);
      return {
        id: s[0],
        name: s[1] || liveSlot?.name || '',
        ...(s[6] ? { timeHint: s[6] } : {}),
        targets: { calories: s[2], protein: s[3], carbs: s[4], fat: s[5] },
        ...(liveSlot?.recommendedOptions ? { recommendedOptions: liveSlot.recommendedOptions } : {}),
      };
    }),
  };
}

/**
 * The trainee's plan fields as they were on `date`: the live plan, or the history entry in force.
 * Everything else on the object is kept, so the result can stand in for the trainee wherever the
 * plan is read (`getActiveTraineeTemplate`, slot labels, tolerance).
 */
export function traineePlanForDate<T extends PlanFields>(trainee: T, date: string | undefined): T {
  const v = targetVersionForDate(trainee, date);
  if (!v) return trainee;
  const workoutTemplate = templateFromVersion(v.w, trainee.workoutTemplate, 'workout', v.tol);
  const restTemplate = v.split
    ? v.r
      ? templateFromVersion(v.r, trainee.restTemplate, 'rest', v.tol)
      : workoutTemplate
    : trainee.restTemplate;
  return {
    ...trainee,
    enableWorkoutRestSplit: Boolean(v.split),
    tolerancePercent: v.tol,
    workoutTemplate,
    restTemplate,
  };
}

/**
 * For a coach roster payload: only the entries that can cover the days sent (`fromDate` on).
 * The trainee's own profile and the coach preview keep the full history.
 */
export function trimTargetHistoryFrom(
  history: TargetVersion[] | undefined,
  fromDate: string
): TargetVersion[] | undefined {
  if (!Array.isArray(history) || history.length === 0) return history;
  if (!isDateKey(fromDate)) return history;
  const out = history.filter((v) => v.until >= fromDate);
  return out;
}

/**
 * A short signature of the whole stored history (FNV-1a over its JSON). The server sends it with every trimmed copy,
 * so a client can tell whether versions it already holds for older days are still the stored ones.
 */
export function targetHistorySignature(history: TargetVersion[] | undefined): string {
  if (!Array.isArray(history) || history.length === 0) return '';
  const text = JSON.stringify(history);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${history.length}-${h.toString(36)}`;
}

/**
 * Merges the versions a client holds with a fresh (trimmed) copy from the server. Only when both come from the same
 * stored history (`sameHistory`, by signature): then the union is still a true subset of it, and every held day keeps
 * the version that covers it. Otherwise the server's copy alone.
 */
export function mergeKnownTargetVersions(
  serverHistory: TargetVersion[] | undefined,
  heldHistory: TargetVersion[] | undefined,
  sameHistory: boolean
): TargetVersion[] | undefined {
  if (!sameHistory || !Array.isArray(heldHistory) || heldHistory.length === 0) return serverHistory;
  const byUntil = new Map<string, TargetVersion>();
  for (const v of heldHistory) if (v && isDateKey(v.until)) byUntil.set(v.until, v);
  for (const v of Array.isArray(serverHistory) ? serverHistory : []) if (v && isDateKey(v.until)) byUntil.set(v.until, v);
  return Array.from(byUntil.values()).sort((a, b) => (a.until < b.until ? -1 : a.until > b.until ? 1 : 0));
}
