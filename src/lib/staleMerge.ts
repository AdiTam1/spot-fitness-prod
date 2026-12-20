/**
 * Three-way merges that stop a stale device from erasing what the same user (or the coach) saved elsewhere.
 *
 * The client sends, next to its edited values, a compact BASE: what it held BEFORE the edit (short content
 * signatures of list entries, the meal slots of a day, the water count). The server compares that base with what is
 * stored now: anything stored that the client never saw was written elsewhere after the client last synced, and is
 * kept; anything the client saw and left out was removed by the client, and goes. Without a base (older builds) the
 * incoming value wins, exactly as before.
 *
 * Pure and isomorphic (client builds the base, server applies it): no Node or DOM APIs.
 */
import type { DailyLog, TraineeProfile } from '@/types/nutrition';

/** Deterministic JSON (object keys sorted), so equal content always gives equal signatures. */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}

/** Short content signature (FNV-1a 32-bit, base36): enough to tell versions apart, not a security hash. */
export function entrySig(v: unknown): string {
  const s = stableStringify(v);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export function sigList(arr: unknown): string[] {
  return Array.isArray(arr) ? arr.map(entrySig) : [];
}

const MAX_BASE_SIGS = 500;

/** A base list from the request: strings only, bounded. `undefined` (no base) keeps the old "incoming wins". */
export function readBaseSigs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 16).slice(0, MAX_BASE_SIGS);
}

/**
 * Merges a keyed list. For every key:
 * - only in the stored list: kept if the client never saw that version (added/changed elsewhere), else dropped
 *   (the client removed it);
 * - only in the incoming list: kept if the client changed or added it, else dropped (removed elsewhere after the
 *   client last synced, and the client did not touch it);
 * - in both: the stored version is kept when the client left the entry untouched and it changed elsewhere;
 *   otherwise the client's version.
 * The result keeps the incoming order, then the entries kept from the stored list.
 */
export function mergeKeyedThreeWay<T>(
  stored: T[] | undefined,
  incoming: T[] | undefined,
  baseSigs: string[] | undefined,
  key: (entry: T) => string
): T[] | undefined {
  if (!baseSigs || !Array.isArray(incoming)) return incoming;
  const storedList = Array.isArray(stored) ? stored : [];
  const base = new Set(baseSigs);
  const storedByKey = new Map<string, T>();
  for (const e of storedList) storedByKey.set(key(e), e);
  const incomingKeys = new Set<string>();
  const out: T[] = [];
  for (const inc of incoming) {
    const k = key(inc);
    incomingKeys.add(k);
    const sto = storedByKey.get(k);
    const clientUntouched = base.has(entrySig(inc));
    if (sto === undefined) {
      if (!clientUntouched) out.push(inc); // added by this client (an untouched entry missing on the server was removed there)
      continue;
    }
    const changedElsewhere = !base.has(entrySig(sto));
    out.push(clientUntouched && changedElsewhere ? sto : inc);
  }
  for (const sto of storedList) {
    const k = key(sto);
    if (incomingKeys.has(k)) continue;
    if (!base.has(entrySig(sto))) out.push(sto); // written elsewhere after the client's copy
  }
  return out;
}

/** A counter edited from a stale copy: apply the client's CHANGE to the stored value instead of its absolute value. */
export function mergeCounter(stored: number | undefined, incoming: number, base: unknown, min: number, max: number): number {
  if (typeof base !== 'number' || !Number.isFinite(base)) return incoming;
  const cur = typeof stored === 'number' && Number.isFinite(stored) ? stored : 0;
  if (cur === base) return incoming;
  const next = cur + (incoming - base);
  return Math.round(Math.min(max, Math.max(min, next)) * 100) / 100;
}

// ---------------------------------------------------------------------------------------------------------------
// Days
// ---------------------------------------------------------------------------------------------------------------

export interface DayBase {
  /** meal slots the client held for the day */
  slots: string[];
  waterCups?: number;
  /** signatures of the cardio sessions the client held */
  cardio?: string[];
}

export function buildDayBase(day: DailyLog | undefined): DayBase {
  return {
    slots: Object.keys(day?.meals || {}),
    ...(typeof day?.waterCups === 'number' ? { waterCups: day.waterCups } : {}),
    ...(Array.isArray(day?.cardioLog?.sessions) ? { cardio: sigList(day!.cardioLog!.sessions) } : {}),
  };
}

export function readDayBase(raw: unknown): DayBase | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.slots)) return undefined;
  return {
    slots: r.slots.filter((s): s is string => typeof s === 'string' && s.length <= 120).slice(0, 40),
    ...(typeof r.waterCups === 'number' && Number.isFinite(r.waterCups) ? { waterCups: r.waterCups } : {}),
    ...(readBaseSigs(r.cardio) ? { cardio: readBaseSigs(r.cardio) } : {}),
  };
}

type CardioSession = NonNullable<NonNullable<DailyLog['cardioLog']>['sessions']>[number];
const cardioKey = (s: CardioSession) => String((s as { id?: unknown })?.id ?? entrySig(s));

/**
 * A whole day sent by a full save, merged with the stored day:
 * - a meal slot stored now that the client did not hold (added elsewhere) is kept; one the client held and left out
 *   was removed by the client and goes (the meals the client sent go through staleLogsGuard as before);
 * - water: the client's change is applied to the stored count;
 * - cardio sessions: keyed three-way merge.
 */
export function mergeDayWithBase(stored: DailyLog | undefined, incoming: DailyLog, base: DayBase | undefined): DailyLog {
  if (!base || !stored) return incoming;
  let out = incoming;
  const baseSlots = new Set(base.slots);
  const incomingMeals = incoming.meals || {};
  const keptFromStored: Record<string, NonNullable<DailyLog['meals']>[string]> = {};
  for (const [slotId, meal] of Object.entries(stored.meals || {})) {
    if (incomingMeals[slotId] || baseSlots.has(slotId)) continue;
    keptFromStored[slotId] = meal;
  }
  if (Object.keys(keptFromStored).length > 0) out = { ...out, meals: { ...incomingMeals, ...keptFromStored } };
  if (typeof incoming.waterCups === 'number' && typeof base.waterCups === 'number') {
    const water = mergeCounter(stored.waterCups, incoming.waterCups, base.waterCups, 0, 50);
    if (water !== incoming.waterCups) out = { ...out, waterCups: water };
  }
  if (base.cardio && Array.isArray(incoming.cardioLog?.sessions)) {
    const merged = mergeKeyedThreeWay<CardioSession>(stored.cardioLog?.sessions, incoming.cardioLog!.sessions, base.cardio, cardioKey);
    if (merged && merged !== incoming.cardioLog!.sessions) out = { ...out, cardioLog: { ...incoming.cardioLog!, sessions: merged } };
  }
  return out;
}

/** Cardio sessions sent by `patch-day-metrics`, merged with the stored ones (same rule). */
export function mergeCardioSessions(stored: DailyLog | undefined, incomingSessions: unknown, baseSigs: string[] | undefined): unknown {
  if (!baseSigs || !Array.isArray(incomingSessions)) return incomingSessions;
  return mergeKeyedThreeWay<CardioSession>(stored?.cardioLog?.sessions, incomingSessions as CardioSession[], baseSigs, cardioKey);
}

// ---------------------------------------------------------------------------------------------------------------
// Profile lists sent by a full save (`trainee-self-update`)
// ---------------------------------------------------------------------------------------------------------------

/** The profile lists a full save may carry, and the key that identifies an entry in each. */
export const PROFILE_LIST_KEYS = {
  weightHistory: (e: { date?: unknown }) => String(e?.date ?? ''),
  measurementsHistory: (e: { date?: unknown }) => String(e?.date ?? ''),
  weeklyCheckIns: (e: { id?: unknown; date?: unknown }) => String(e?.id ?? e?.date ?? ''),
  favoriteFoodIds: (e: unknown) => String(e),
  savedMeals: (e: { id?: unknown }) => String(e?.id ?? ''),
  customServingTools: (e: { id?: unknown }) => String(e?.id ?? ''),
  customFoodUnits: (e: { id?: unknown }) => String(e?.id ?? ''),
} as const;
export type ProfileListField = keyof typeof PROFILE_LIST_KEYS;
const PROFILE_LIST_FIELDS = Object.keys(PROFILE_LIST_KEYS) as ProfileListField[];

export interface FullSaveBases {
  fields?: Partial<Record<ProfileListField, string[]>>;
  days?: Record<string, DayBase>;
}

/**
 * Client side: the base for a full save, from the profile as it was before the edit. Only for what the delta
 * carries (a list field in it, a day in it), so an unchanged field costs nothing.
 */
export function buildFullSaveBases(prev: TraineeProfile | undefined, delta: Partial<TraineeProfile>): FullSaveBases | undefined {
  if (!prev) return undefined;
  const fields: Partial<Record<ProfileListField, string[]>> = {};
  for (const f of PROFILE_LIST_FIELDS) {
    if (delta[f] !== undefined) fields[f] = sigList(prev[f]);
  }
  const days: Record<string, DayBase> = {};
  for (const dateKey of Object.keys(delta.logs || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
    const prevDay = prev.logs?.[dateKey];
    if (prevDay) days[dateKey] = buildDayBase(prevDay);
  }
  const out: FullSaveBases = {};
  if (Object.keys(fields).length > 0) out.fields = fields;
  if (Object.keys(days).length > 0) out.days = days;
  return out.fields || out.days ? out : undefined;
}

/** Server side: the profile lists and days of a full save, merged with what is stored (no-op without a base). */
export function applyFullSaveBases<T extends Partial<TraineeProfile>>(existing: TraineeProfile, input: T, rawBases: unknown): T {
  if (!rawBases || typeof rawBases !== 'object') return input;
  const bases = rawBases as { fields?: unknown; days?: unknown };
  let out: T = input;
  const fields = bases.fields && typeof bases.fields === 'object' ? (bases.fields as Record<string, unknown>) : {};
  for (const f of PROFILE_LIST_FIELDS) {
    const baseSigs = readBaseSigs(fields[f]);
    const incoming = input[f] as unknown[] | undefined;
    if (!baseSigs || !Array.isArray(incoming)) continue;
    const merged = mergeKeyedThreeWay<unknown>(
      existing[f] as unknown[] | undefined,
      incoming,
      baseSigs,
      PROFILE_LIST_KEYS[f] as (e: unknown) => string
    );
    out = { ...out, [f]: merged };
  }
  const days = bases.days && typeof bases.days === 'object' ? (bases.days as Record<string, unknown>) : {};
  if (input.logs && Object.keys(days).length > 0) {
    const logs = { ...input.logs };
    for (const [dateKey, rawBase] of Object.entries(days).slice(0, 62)) {
      const incomingDay = logs[dateKey];
      if (!incomingDay) continue;
      logs[dateKey] = mergeDayWithBase(existing.logs?.[dateKey], incomingDay, readDayBase(rawBase));
    }
    out = { ...out, logs };
  }
  return out;
}
