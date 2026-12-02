/**
 * Walk / run sessions: shared, pure helpers (no server or React imports) so the client
 * form, the /api/data sanitizer, exports and coach alerts all agree on the same rules.
 *
 * Storage model (inside DailyLog.cardioLog, which stays the single container per day):
 *   { completed, mode, durationMinutes, sessions: CardioSession[] }
 * `completed` / `mode` / `durationMinutes` are DERIVED from `sessions` by buildCardioLog,
 * so older readers (counters, alerts, exports) keep working. Logs written before sessions
 * existed have no `sessions` array; getCardioSessions maps them to one legacy session.
 */
import type {
  CardioIntensity,
  CardioSession,
  DailyCardioLog,
  TraineeActivityTargets,
} from '@/types/nutrition';

export const MAX_CARDIO_SESSIONS_PER_DAY = 6;
export const MIN_CARDIO_MINUTES = 1;
export const MAX_CARDIO_SESSION_MINUTES = 600;
export const MAX_CARDIO_DAY_MINUTES = 1440;
export const MAX_CARDIO_DISTANCE_KM = 100;
/** Hard physical bounds for an entered distance; outside them the distance is rejected. */
export const MIN_CARDIO_SPEED_KMH = 0.5;
export const MAX_CARDIO_SPEED_KMH = 30;

export const CARDIO_INTENSITIES: readonly CardioIntensity[] = [
  'slow-walk',
  'fast-walk',
  'slow-run',
  'fast-run',
];

export const CARDIO_INTENSITY_META: Record<
  CardioIntensity,
  { label: string; mode: 'walk' | 'run'; typicalKmh: [number, number] }
> = {
  'slow-walk': { label: 'הליכה איטית', mode: 'walk', typicalKmh: [2, 4.5] },
  'fast-walk': { label: 'הליכה מהירה', mode: 'walk', typicalKmh: [4.5, 7] },
  'slow-run': { label: 'ריצה איטית', mode: 'run', typicalKmh: [6, 10] },
  'fast-run': { label: 'ריצה מהירה', mode: 'run', typicalKmh: [9, 20] },
};

export function isCardioIntensity(value: unknown): value is CardioIntensity {
  return typeof value === 'string' && (CARDIO_INTENSITIES as readonly string[]).includes(value);
}

/** km/h with one decimal, or undefined when it cannot be computed. */
export function cardioSpeedKmh(durationMinutes: number, distanceKm?: number): number | undefined {
  if (!(durationMinutes > 0) || !(typeof distanceKm === 'number' && distanceKm > 0)) return undefined;
  return Math.round((distanceKm / (durationMinutes / 60)) * 10) / 10;
}

/** Average pace as "m:ss" per km, or undefined when it cannot be computed. */
export function cardioPaceLabel(durationMinutes: number, distanceKm?: number): string | undefined {
  if (!(durationMinutes > 0) || !(typeof distanceKm === 'number' && distanceKm > 0)) return undefined;
  const secPerKm = Math.round((durationMinutes * 60) / distanceKm);
  const m = Math.floor(secPerKm / 60);
  const s = secPerKm % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export type CardioSpeedCheck = 'none' | 'ok' | 'slow' | 'fast' | 'impossible';

/**
 * 'impossible' is a hard rejection; 'slow' / 'fast' are soft hints (speed far outside the
 * typical range of the chosen intensity) that the UI shows but does not block.
 */
export function checkCardioSpeed(
  intensity: CardioIntensity,
  durationMinutes: number,
  distanceKm?: number
): CardioSpeedCheck {
  const speed = cardioSpeedKmh(durationMinutes, distanceKm);
  if (speed === undefined) return 'none';
  if (speed < MIN_CARDIO_SPEED_KMH || speed > MAX_CARDIO_SPEED_KMH) return 'impossible';
  const [lo, hi] = CARDIO_INTENSITY_META[intensity].typicalKmh;
  if (speed < lo * 0.75) return 'slow';
  if (speed > hi * 1.25) return 'fast';
  return 'ok';
}

function clampInt(value: unknown, min: number, max: number): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  if (r < min) return null;
  return Math.min(max, r);
}

/** Returns a clean session, or null when the entry is unusable (bad intensity / duration). */
export function normalizeCardioSession(raw: unknown, fallbackId: string): CardioSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isCardioIntensity(r.intensity)) return null;
  const durationMinutes = clampInt(r.durationMinutes, MIN_CARDIO_MINUTES, MAX_CARDIO_SESSION_MINUTES);
  if (durationMinutes === null) return null;
  const id =
    typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(r.id) ? r.id : fallbackId;

  const session: CardioSession = { id, intensity: r.intensity, durationMinutes };

  const rawKm = Number(r.distanceKm);
  if (r.distanceKm !== null && r.distanceKm !== undefined && r.distanceKm !== '' && Number.isFinite(rawKm) && rawKm > 0) {
    const km = Math.round(Math.min(MAX_CARDIO_DISTANCE_KM, rawKm) * 100) / 100;
    const speed = cardioSpeedKmh(durationMinutes, km);
    // An impossible speed means the distance is a typo: drop it, keep the session.
    if (km > 0 && speed !== undefined && speed >= MIN_CARDIO_SPEED_KMH && speed <= MAX_CARDIO_SPEED_KMH) {
      session.distanceKm = km;
    }
  }
  return session;
}

/** Sanitizes an untrusted sessions array: caps count, drops bad entries, dedupes ids, caps day total. */
export function normalizeCardioSessions(raw: unknown): CardioSession[] {
  if (!Array.isArray(raw)) return [];
  const out: CardioSession[] = [];
  const seen = new Set<string>();
  let totalMinutes = 0;
  // Bound the work done on hostile input before mapping.
  for (const [i, item] of raw.slice(0, MAX_CARDIO_SESSIONS_PER_DAY * 2).entries()) {
    if (out.length >= MAX_CARDIO_SESSIONS_PER_DAY) break;
    const s = normalizeCardioSession(item, `s${i}`);
    if (!s) continue;
    if (totalMinutes + s.durationMinutes > MAX_CARDIO_DAY_MINUTES) continue;
    let id = s.id;
    for (let n = 1; seen.has(id); n++) id = `${s.id.slice(0, 20)}_${n}`;
    seen.add(id);
    totalMinutes += s.durationMinutes;
    out.push({ ...s, id });
  }
  return out;
}

/** Builds the stored day log from sessions, deriving completed / mode / durationMinutes. */
export function buildCardioLog(sessions: unknown): DailyCardioLog {
  const clean = normalizeCardioSessions(sessions);
  // An explicit empty `sessions` array (not a bare {completed:false}) is what tells the server
  // "the user removed everything"; a bare {completed:false} is how a stale client un-toggles.
  if (clean.length === 0) return { completed: false, sessions: [] };
  return {
    completed: true,
    mode: clean.some((s) => CARDIO_INTENSITY_META[s.intensity].mode === 'run') ? 'run' : 'walk',
    durationMinutes: clean.reduce((sum, s) => sum + s.durationMinutes, 0),
    sessions: clean,
  };
}

function inferLegacyIntensity(log: DailyCardioLog): CardioIntensity {
  if (log.mode === 'run') return 'slow-run';
  return typeof log.label === 'string' && log.label.includes('מהירה') ? 'fast-walk' : 'slow-walk';
}

export const LEGACY_CARDIO_SESSION_ID = 'legacy';

/** Maps a legacy single-entry payload (stale client) to a session, or null if unusable. */
export function legacyEntryToSession(raw: Record<string, unknown>, id: string): CardioSession | null {
  const log: DailyCardioLog = {
    completed: Boolean(raw.completed),
    mode: raw.mode === 'run' ? 'run' : 'walk',
    label: typeof raw.label === 'string' ? raw.label : undefined,
  };
  const durationMinutes = clampInt(raw.durationMinutes ?? 30, MIN_CARDIO_MINUTES, MAX_CARDIO_SESSION_MINUTES);
  if (durationMinutes === null) return null;
  return { id, intensity: inferLegacyIntensity(log), durationMinutes };
}

/** Sessions of a day; pre-sessions logs map to a single legacy session so totals still count. */
export function getCardioSessions(log?: DailyCardioLog | null): CardioSession[] {
  if (!log) return [];
  if (Array.isArray(log.sessions)) return normalizeCardioSessions(log.sessions);
  if (log.completed && Number(log.durationMinutes) > 0) {
    const durationMinutes = clampInt(log.durationMinutes, MIN_CARDIO_MINUTES, MAX_CARDIO_SESSION_MINUTES);
    if (durationMinutes !== null) {
      return [{ id: LEGACY_CARDIO_SESSION_ID, intensity: inferLegacyIntensity(log), durationMinutes }];
    }
  }
  return [];
}

export interface CardioTotals {
  minutes: number;
  km: number;
  sessions: number;
  /** Days that count as "done" (completed flag, including legacy logs with no minutes). */
  activeDays: number;
}

export function cardioTotalsForLogs(
  logs: Record<string, { cardioLog?: DailyCardioLog } | undefined> | undefined,
  dates: readonly string[]
): CardioTotals {
  let minutes = 0;
  let km = 0;
  let sessions = 0;
  let activeDays = 0;
  for (const d of dates) {
    const log = logs?.[d]?.cardioLog;
    if (!log?.completed) continue;
    activeDays += 1;
    for (const s of getCardioSessions(log)) {
      minutes += s.durationMinutes;
      km += s.distanceKm ?? 0;
      sessions += 1;
    }
  }
  return { minutes, km: Math.round(km * 10) / 10, sessions, activeDays };
}

/** Weekly minutes goal: explicit coach value, else the old "N sessions × default minutes". */
export function getWeeklyCardioMinutesTarget(
  targets?: Partial<
    Pick<TraineeActivityTargets, 'weeklyCardioTarget' | 'cardioTargetMinutes' | 'weeklyCardioMinutesTarget'>
  > | null
): number {
  // An explicit 0 means "no weekly goal"; null / undefined mean "not set, derive it".
  const rawExplicit = targets?.weeklyCardioMinutesTarget;
  const explicit = Number(rawExplicit);
  if (rawExplicit !== null && rawExplicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return Math.round(explicit);
  }
  const perWeek = Number(targets?.weeklyCardioTarget ?? 3);
  const perSession = Number(targets?.cardioTargetMinutes ?? 35);
  return Math.max(0, Math.round((Number.isFinite(perWeek) ? perWeek : 3) * (Number.isFinite(perSession) ? perSession : 35)));
}

function fmtKm(km: number): string {
  return String(Number(km.toFixed(2)));
}

export function formatCardioSession(s: CardioSession): string {
  const parts = [CARDIO_INTENSITY_META[s.intensity].label, `${s.durationMinutes} דק׳`];
  if (s.distanceKm) parts.push(`${fmtKm(s.distanceKm)} ק״מ`);
  return parts.join(' · ');
}

/** One-line description of the day's sessions (alerts, exports). Empty when nothing logged. */
export function formatCardioSummary(log?: DailyCardioLog | null): string {
  return getCardioSessions(log).map(formatCardioSession).join(', ');
}

export function formatKm(km: number): string {
  return Number(km.toFixed(1)).toString();
}

/** Client-side id for a new session (not security sensitive). */
export function newCardioSessionId(): string {
  return Math.random().toString(36).slice(2, 10);
}
