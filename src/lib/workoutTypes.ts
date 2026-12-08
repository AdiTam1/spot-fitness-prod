/**
 * Workout types a trainee may log. The coach chooses them (activityTargets.workoutTypes); when the list is empty the app
 * offers DEFAULT_WORKOUT_TYPES. This file is the ONLY place that spells the default list: the trainee and coach screens,
 * /api/data, the DB loader and the MCP tools all import it (an architecture guard fails the build if a copy appears).
 */
import type { DailyWorkoutLog, TraineeProfile, WorkoutTypeCatalogEntry } from '@/types/nutrition';

export const DEFAULT_WORKOUT_TYPES: readonly string[] = ['אימון כוח A', 'אימון כוח B', 'Full Body'];

/** Quick-add chips in the coach's activity settings: the defaults first, then more common types. */
export const WORKOUT_TYPE_SUGGESTIONS: readonly string[] = [
  ...DEFAULT_WORKOUT_TYPES.slice(0, 2),
  'אימון כוח C',
  ...DEFAULT_WORKOUT_TYPES.slice(2),
  'פלג גוף עליון',
  'פלג גוף תחתון',
  'Push (דחיפה)',
  'Pull (משיכה)',
  'Legs (רגליים)',
  'פילאטיס / ליבה',
];

export function allowedWorkoutTypes(t: Pick<TraineeProfile, 'activityTargets'>): string[] {
  const own = (t.activityTargets?.workoutTypes || []).filter((x) => typeof x === 'string' && x.trim());
  return own.length > 0 ? own : [...DEFAULT_WORKOUT_TYPES];
}

/** The listed spelling of `raw` (ignoring spaces and letter case), or null when it is not one of the trainee's types. */
export function matchWorkoutType(t: Pick<TraineeProfile, 'activityTargets'>, raw: string): string | null {
  const want = raw.trim().toLowerCase();
  return allowedWorkoutTypes(t).find((x) => x.trim().toLowerCase() === want) ?? null;
}

/** Trimmed list without duplicates (ignoring spaces and letter case); the first spelling wins. */
export function dedupeWorkoutTypes(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim();
    // inner runs of spaces count as one ("Full  Body" = "Full Body"); the first spelling is the one kept
    const key = clean.toLowerCase().replace(/\s+/g, ' ');
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Stable ids (plan: docs/specs/WORKOUT_TYPE_IDS_PLAN.md). Additive: labels stay the only required input everywhere.
// ---------------------------------------------------------------------------------------------------------------------

/** Fixed ids of the default types, by position in DEFAULT_WORKOUT_TYPES. */
export const DEFAULT_WORKOUT_TYPE_IDS: readonly string[] = ['strength_a', 'strength_b', 'full_body'];

export const MAX_WORKOUT_TYPES = 15;

type CatalogHolder = Pick<TraineeProfile, 'activityTargets'>;

export function normalizeWorkoutLabel(label: string): string {
  return label.trim().toLowerCase();
}

/** Deterministic id for a legacy (pre-catalog) label: FNV-1a 32-bit of the normalized label. Pinned by tests. */
export function legacyWorkoutTypeId(label: string): string {
  const defaultIdx = DEFAULT_WORKOUT_TYPES.findIndex((d) => normalizeWorkoutLabel(d) === normalizeWorkoutLabel(label));
  if (defaultIdx >= 0) return DEFAULT_WORKOUT_TYPE_IDS[defaultIdx];
  let h = 0x811c9dc5;
  for (const ch of normalizeWorkoutLabel(label)) {
    for (let c = ch.codePointAt(0)!, i = 0; i < 4; i++, c >>>= 8) {
      h ^= c & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return `wt_${h.toString(16).padStart(8, '0')}`;
}

function randomWorkoutTypeId(rng: () => number): string {
  let out = '';
  for (let i = 0; i < 8; i++) out += 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(rng() * 36)];
  return `wt_${out}`;
}

function defaultRng(): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0] / 0x100000000;
}

/**
 * The trainee's catalog. Uses the stored one when valid; otherwise builds it from the legacy label list
 * (or the defaults) with deterministic ids, so reads before the first catalog save are consistent.
 */
export function catalogFor(t: CatalogHolder): WorkoutTypeCatalogEntry[] {
  const stored = t.activityTargets?.workoutTypeCatalog;
  if (Array.isArray(stored)) {
    const valid = stored.filter(
      (e): e is WorkoutTypeCatalogEntry =>
        Boolean(e) && typeof e.id === 'string' && e.id.trim() !== '' && typeof e.label === 'string' && e.label.trim() !== ''
    );
    if (valid.length > 0) return valid;
  }
  const seenIds = new Set<string>();
  const out: WorkoutTypeCatalogEntry[] = [];
  for (const label of dedupeWorkoutTypes(allowedWorkoutTypes(t))) {
    const id = legacyWorkoutTypeId(label);
    if (seenIds.has(id)) continue; // hash collision between two distinct labels: the later one stays id-less in reads
    seenIds.add(id);
    out.push({ id, label });
  }
  return out;
}

export interface IncomingWorkoutType {
  id?: unknown;
  label: string;
}

/**
 * Coach save: merge what the coach sent with the stored catalog. Ids are never trusted from the client unless they
 * already exist in `prev` (so an old client that sends labels only, or a forged id, cannot detach history).
 *  - known id            -> same id, new label (rename)
 *  - known label         -> that entry's id (label-only clients)
 *  - default label       -> the default id, when free
 *  - anything else       -> fresh random id (never reused, never derived from the label)
 * Duplicates (ignoring case/spaces) collapse to the first; the result is capped at MAX_WORKOUT_TYPES.
 */
export function mergeWorkoutCatalog(
  prev: readonly WorkoutTypeCatalogEntry[],
  incoming: readonly IncomingWorkoutType[],
  rng: () => number = defaultRng
): WorkoutTypeCatalogEntry[] {
  const prevById = new Map(prev.map((e) => [e.id, e]));
  const prevByLabel = new Map(prev.map((e) => [normalizeWorkoutLabel(e.label), e]));
  const usedIds = new Set<string>();
  const usedLabels = new Set<string>();
  const out: WorkoutTypeCatalogEntry[] = [];
  for (const item of incoming) {
    if (out.length >= MAX_WORKOUT_TYPES) break;
    const label = typeof item?.label === 'string' ? item.label.trim() : '';
    const key = normalizeWorkoutLabel(label);
    if (!label || usedLabels.has(key)) continue;
    let id: string | undefined;
    const byId = typeof item.id === 'string' ? prevById.get(item.id) : undefined;
    if (byId && !usedIds.has(byId.id)) id = byId.id;
    if (!id) {
      const byLabel = prevByLabel.get(key);
      if (byLabel && !usedIds.has(byLabel.id)) id = byLabel.id;
    }
    if (!id) {
      const defaultIdx = DEFAULT_WORKOUT_TYPES.findIndex((d) => normalizeWorkoutLabel(d) === key);
      const defId = defaultIdx >= 0 ? DEFAULT_WORKOUT_TYPE_IDS[defaultIdx] : undefined;
      // A default id is only reused when it is free in BOTH the new list and the old catalog (never reattach history).
      if (defId && !usedIds.has(defId) && (!prevById.has(defId) || prevById.get(defId)!.label.toLowerCase() === key)) id = defId;
    }
    if (!id) {
      do id = randomWorkoutTypeId(rng);
      while (usedIds.has(id) || prevById.has(id));
    }
    usedIds.add(id);
    usedLabels.add(key);
    out.push({ id, label });
  }
  return out;
}

/** Id + canonical label for a raw label or id, or null when it is not one of the trainee's types. */
export function resolveWorkoutType(t: CatalogHolder, input: { id?: string; label?: string }): WorkoutTypeCatalogEntry | null {
  const catalog = catalogFor(t);
  if (input.id) {
    const byId = catalog.find((e) => e.id === input.id);
    if (byId) return byId;
  }
  if (input.label) {
    const key = normalizeWorkoutLabel(input.label);
    return catalog.find((e) => normalizeWorkoutLabel(e.label) === key) ?? null;
  }
  return null;
}

/** What to show for a logged workout: the current label of its id, else the label stored with the log. */
export function displayWorkoutLabel(t: CatalogHolder, log: Pick<DailyWorkoutLog, 'workoutType' | 'workoutTypeId'> | undefined): string | undefined {
  if (!log) return undefined;
  if (log.workoutTypeId) {
    const hit = catalogFor(t).find((e) => e.id === log.workoutTypeId);
    if (hit) return hit.label;
  }
  return log.workoutType || undefined;
}

/** True when `log` is the type `entry`: ids when both exist, otherwise labels ignoring case/spaces (today's behaviour). */
export function isWorkoutTypeSelected(
  t: CatalogHolder,
  log: Pick<DailyWorkoutLog, 'workoutType' | 'workoutTypeId'> | undefined,
  entry: WorkoutTypeCatalogEntry
): boolean {
  if (!log) return false;
  if (log.workoutTypeId) return log.workoutTypeId === entry.id;
  return Boolean(log.workoutType) && normalizeWorkoutLabel(log.workoutType!) === normalizeWorkoutLabel(entry.label);
}

/**
 * Server-owned `workoutTypeId`: whatever the client sent is dropped and recomputed.
 *  - the day already stored the same label with an id -> keep that id (history stays attached even if the coach later removes the type)
 *  - otherwise the id of the matching catalog entry
 *  - no match (legacy / removed / free text kept as "current") -> no id; readers fall back to the label
 */
export function stampWorkoutLog(t: CatalogHolder, stored: DailyWorkoutLog | undefined, next: DailyWorkoutLog | undefined): DailyWorkoutLog | undefined {
  if (!next || typeof next !== 'object') return next;
  const { workoutTypeId: _clientId, ...rest } = next;
  void _clientId;
  const label = typeof rest.workoutType === 'string' ? rest.workoutType.trim() : '';
  if (!label) return rest;
  if (stored?.workoutTypeId && stored.workoutType && normalizeWorkoutLabel(stored.workoutType) === normalizeWorkoutLabel(label)) {
    return { ...rest, workoutTypeId: stored.workoutTypeId };
  }
  const hit = resolveWorkoutType(t, { label });
  return hit ? { ...rest, workoutTypeId: hit.id } : rest;
}

/**
 * Rename-time backfill. The moment a type is renamed is the last moment the old label can still be tied to the type,
 * so days logged before ids existed (no `workoutTypeId`, label == the OLD label) get the id now. Only that trainee's days,
 * only matching days, nothing else changes. Returns the same object when nothing matches.
 */
export function stampRenamedWorkoutLogs<L extends Record<string, { workoutLog?: DailyWorkoutLog } | undefined>>(
  logs: L | undefined,
  prevCatalog: readonly WorkoutTypeCatalogEntry[],
  nextCatalog: readonly WorkoutTypeCatalogEntry[]
): L | undefined {
  if (!logs) return logs;
  const nextById = new Map(nextCatalog.map((e) => [e.id, e]));
  const oldLabelToId = new Map<string, string>();
  for (const prev of prevCatalog) {
    const next = nextById.get(prev.id);
    if (next && normalizeWorkoutLabel(next.label) !== normalizeWorkoutLabel(prev.label)) {
      oldLabelToId.set(normalizeWorkoutLabel(prev.label), prev.id);
    }
  }
  if (oldLabelToId.size === 0) return logs;
  let out: L | null = null;
  for (const [dateKey, day] of Object.entries(logs)) {
    const wl = day?.workoutLog;
    if (!wl || wl.workoutTypeId || typeof wl.workoutType !== 'string') continue;
    const id = oldLabelToId.get(normalizeWorkoutLabel(wl.workoutType));
    if (!id) continue;
    out = out || ({ ...logs } as L);
    (out as Record<string, unknown>)[dateKey] = { ...day, workoutLog: { ...wl, workoutTypeId: id } };
  }
  return out || logs;
}
