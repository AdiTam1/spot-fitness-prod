/**
 * Steps history chart: shared, pure helpers (no React / server imports) used by
 * `GET /api/steps/history`, the chart component and the tests.
 *
 * Why a dedicated compact endpoint: trainees only keep a 14-day window of logs in memory, and the
 * only way to get older days through /api/data is `fullHistory=1` (every meal, every photo ref).
 * A 90-day steps/cardio projection is ~2-7 KB, which keeps the "month" view FOT-cheap.
 *
 * Wire format (positional tuples, only days that have data):
 *   [date, steps | null, [[intensityIndex, minutes, km | 0], ...]]
 * `intensityIndex` is the position in CARDIO_INTENSITIES (order pinned by a unit test).
 */
import type { CardioIntensity, CardioSession, DailyCardioLog } from '@/types/nutrition';
import { CARDIO_INTENSITIES, getCardioSessions } from '@/lib/cardio';
import { addDaysIso } from '@/lib/dateUtils';

export const STEPS_HISTORY_MAX_DAYS = 92;
export const STEPS_HISTORY_DEFAULT_DAYS = 30;
export const WEEK_DAYS = 7;
export const MONTH_DAYS = 30;

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

export type StepsHistoryCardio = [number, number, number];
export type StepsHistoryDay = [string, number | null, StepsHistoryCardio[]];

export interface StepsHistoryPayload {
  from: string;
  to: string;
  days: StepsHistoryDay[];
}

/** One day as the chart consumes it. */
export interface StepsChartDay {
  date: string;
  steps: number | null;
  sessions: CardioSession[];
  minutes: number;
  km: number;
}

type LogLike = { steps?: unknown; cardioLog?: DailyCardioLog | null } | undefined | null;

function cleanSteps(raw: unknown): number | null {
  const n = Number(raw);
  if (raw === null || raw === undefined || raw === '' || !Number.isFinite(n) || n < 0) return null;
  return Math.min(200_000, Math.round(n));
}

function totalsOf(sessions: CardioSession[]) {
  let minutes = 0;
  let km = 0;
  for (const s of sessions) {
    minutes += s.durationMinutes;
    km += s.distanceKm ?? 0;
  }
  return { minutes, km: Math.round(km * 100) / 100 };
}

function toChartDay(date: string, steps: number | null, sessions: CardioSession[]): StepsChartDay {
  return { date, steps, sessions, ...totalsOf(sessions) };
}

export function clampHistoryDays(raw: unknown, fallback = STEPS_HISTORY_DEFAULT_DAYS): number {
  // A missing param (null from searchParams.get) or an empty string is "not provided", not 0.
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return fallback;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(STEPS_HISTORY_MAX_DAYS, Math.max(1, n));
}

/** Server-side projection of the stored logs into the compact wire format (oldest first). */
export function buildStepsHistory(
  logs: Record<string, LogLike> | undefined | null,
  from: string,
  to: string
): StepsHistoryDay[] {
  const out: StepsHistoryDay[] = [];
  for (const [date, log] of Object.entries(logs || {})) {
    if (!ISO_RE.test(date) || date < from || date > to || !log) continue;
    const steps = cleanSteps(log.steps);
    const sessions = getCardioSessions(log.cardioLog);
    if (steps === null && sessions.length === 0) continue;
    out.push([
      date,
      steps,
      sessions.map((s): StepsHistoryCardio => [
        CARDIO_INTENSITIES.indexOf(s.intensity),
        s.durationMinutes,
        s.distanceKm ?? 0,
      ]),
    ]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Client-side decode of an untrusted response: ignores anything malformed. */
export function decodeStepsHistory(raw: unknown): Map<string, StepsChartDay> {
  const map = new Map<string, StepsChartDay>();
  const days = (raw as { days?: unknown } | null)?.days;
  if (!Array.isArray(days)) return map;
  for (const row of days.slice(0, STEPS_HISTORY_MAX_DAYS + 5)) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !ISO_RE.test(row[0])) continue;
    const sessions: CardioSession[] = [];
    if (Array.isArray(row[2])) {
      row[2].slice(0, 12).forEach((t: unknown, i: number) => {
        if (!Array.isArray(t)) return;
        const intensity: CardioIntensity | undefined = CARDIO_INTENSITIES[Number(t[0])];
        const minutes = Number(t[1]);
        if (!intensity || !Number.isFinite(minutes) || minutes < 1) return;
        const km = Number(t[2]);
        sessions.push({
          id: `h${i}`,
          intensity,
          durationMinutes: Math.round(minutes),
          ...(Number.isFinite(km) && km > 0 ? { distanceKm: km } : {}),
        });
      });
    }
    map.set(row[0], toChartDay(row[0], cleanSteps(row[1]), sessions));
  }
  return map;
}

/**
 * Chart days for `dates`: the freshest local log wins (today's steps sync lands there first);
 * days the client does not hold locally (older than its window) come from the fetched history.
 */
export function mergeStepsDays(
  dates: readonly string[],
  local: Record<string, LogLike> | undefined | null,
  remote?: Map<string, StepsChartDay> | null,
  /** Days on/after this date are fully held locally: never take (possibly stale) remote values for them. */
  localAuthoritativeFrom?: string
): StepsChartDay[] {
  return dates.map((date) => {
    const l = local?.[date];
    const r = localAuthoritativeFrom && date >= localAuthoritativeFrom ? undefined : remote?.get(date);
    if (l) {
      const steps = cleanSteps(l.steps) ?? r?.steps ?? null;
      const localSessions = getCardioSessions(l.cardioLog);
      // A local log with no cardioLog at all may simply predate the fetch: fall back to the remote one.
      const sessions = l.cardioLog ? localSessions : r?.sessions ?? [];
      return toChartDay(date, steps, sessions);
    }
    return r ? { ...r } : toChartDay(date, null, []);
  });
}

/**
 * Whether a window starting at `windowFrom` reaches past the days the client holds locally.
 * The server's window cutoff is authoritative; the earliest local log is only a fallback, because the
 * server also keeps a few preserved older dates (pending AI jobs) that must not be mistaken for coverage.
 */
export function needsOlderDays(
  windowFrom: string,
  hasOlderData: boolean,
  cutoffDateIso?: string,
  earliestLocal?: string
): boolean {
  if (!hasOlderData) return false;
  const boundary = cutoffDateIso || earliestLocal || '';
  return !boundary || windowFrom < boundary;
}

/** Rolling window of `rangeDays` ending `offset * rangeDays` days before today. */
export function windowDates(todayIso: string, rangeDays: number, offset: number) {
  const end = addDaysIso(todayIso, -offset * rangeDays);
  const start = addDaysIso(end, -(rangeDays - 1));
  const dates: string[] = [];
  for (let i = 0; i < rangeDays; i++) dates.push(addDaysIso(start, i));
  return { from: start, to: end, dates };
}

/** How many whole periods back the 92-day history can show. */
export function maxPeriodOffset(rangeDays: number): number {
  return Math.max(0, Math.floor((STEPS_HISTORY_MAX_DAYS - rangeDays) / rangeDays));
}

export interface StepsSummary {
  daysWithSteps: number;
  totalSteps: number;
  avgSteps: number;
  daysReachedTarget: number;
  bestDay: { date: string; steps: number } | null;
  cardioDays: number;
  cardioMinutes: number;
  cardioKm: number;
  /** Average steps on days with a documented walk/run vs the other days that have steps. */
  avgOnCardioDays: number | null;
  avgOnOtherDays: number | null;
}

export function summarizeSteps(days: readonly StepsChartDay[], target: number): StepsSummary {
  let totalSteps = 0;
  let daysWithSteps = 0;
  let daysReachedTarget = 0;
  let best: StepsSummary['bestDay'] = null;
  let cardioDays = 0;
  let cardioMinutes = 0;
  let cardioKm = 0;
  let cSum = 0;
  let cN = 0;
  let oSum = 0;
  let oN = 0;
  for (const d of days) {
    const hasCardio = d.sessions.length > 0;
    if (hasCardio) {
      cardioDays += 1;
      cardioMinutes += d.minutes;
      cardioKm += d.km;
    }
    if (d.steps === null) continue;
    daysWithSteps += 1;
    totalSteps += d.steps;
    if (target > 0 && d.steps >= target) daysReachedTarget += 1;
    if (!best || d.steps > best.steps) best = { date: d.date, steps: d.steps };
    if (hasCardio) {
      cSum += d.steps;
      cN += 1;
    } else {
      oSum += d.steps;
      oN += 1;
    }
  }
  return {
    daysWithSteps,
    totalSteps,
    avgSteps: daysWithSteps ? Math.round(totalSteps / daysWithSteps) : 0,
    daysReachedTarget,
    bestDay: best,
    cardioDays,
    cardioMinutes,
    cardioKm: Math.round(cardioKm * 10) / 10,
    avgOnCardioDays: cN ? Math.round(cSum / cN) : null,
    avgOnOtherDays: oN ? Math.round(oSum / oN) : null,
  };
}

/** Y axis: a "nice" ceiling above the data and the target, with at most 5 intervals (6 gridlines incl. 0). */
export function stepsAxis(maxValue: number): { max: number; ticks: number[] } {
  const safe = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 1000;
  const raw = safe / 5;
  const candidates = [500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000];
  const step = candidates.find((c) => c >= raw) ?? Math.ceil(raw / 50000) * 50000;
  const max = Math.ceil(safe / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= max; v += step) ticks.push(v);
  return { max, ticks };
}

/** Earliest ISO date among the local logs ('' when there are none). */
export function earliestLogDate(logs: Record<string, unknown> | undefined | null): string {
  let min = '';
  for (const key of Object.keys(logs || {})) {
    if (ISO_RE.test(key) && (!min || key < min)) min = key;
  }
  return min;
}
