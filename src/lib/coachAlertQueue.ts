/**
 * Coach alert batching. Trainee activity alerts (meal, weight, workout, cardio, water) used to go out one push per save.
 * They wait in a queue and go out as ONE merged push per trainee:
 *   - after 3 minutes when the activity came from the app UI,
 *   - after 5 minutes when it came from an AI agent (MCP), which saves one item per call and often reports a whole day.
 * The window is fixed from the first pending event (the earliest due time wins), so constant activity cannot postpone it.
 *
 * Delivery needs something that calls `GET /api/cron/coach-alerts` about once a minute (Coolify scheduled task; Vercel Hobby
 * cron is daily only). Backstops: every enqueue also flushes whatever is already due, and the daily telemetry cron flushes.
 * If the queue is unavailable (e.g. migration 20261209 not applied yet) alerts are sent immediately, as before; local-file dev mode (no DB) also sends immediately.
 * Delivery is at-most-once: rows are claimed (deleted) before sending, so a crash mid-send drops that alert instead of repeating it.
 */
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import { notifySubscribedCoachesForEvents } from '@/lib/coachAlertEngine';
import type { DetectedCoachAlertEvent } from '@/lib/coachAlertDetector';
import type { TraineeProfile } from '@/types/nutrition';

export type CoachAlertSource = 'app' | 'mcp';
export const COACH_ALERT_DELAY_MS: Record<CoachAlertSource, number> = { app: 3 * 60_000, mcp: 5 * 60_000 };
const MAX_PER_TYPE = 2;

/** Batching needs a durable queue: always on with Supabase; local-file dev mode (no DB) sends immediately. */
export function coachAlertBatchingEnabled(): boolean {
  return Boolean(backendOverride) || Boolean(isSupabaseConfigured && supabase);
}

type Notifier = (params: { trainee: TraineeProfile; events: DetectedCoachAlertEvent[]; origin?: string }) => Promise<void>;
let notifier: Notifier = (p) => notifySubscribedCoachesForEvents(p);
/** Tests replace the sender so no push is attempted. */
export function setCoachNotifierForTests(fn: Notifier | null): void {
  notifier = fn ?? ((p) => notifySubscribedCoachesForEvents(p));
}

export interface QueueBackend {
  enqueue(traineeId: string, events: DetectedCoachAlertEvent[], dueAtIso: string): Promise<void>;
  claimDue(nowIso: string, limit: number): Promise<Array<{ traineeId: string; events: DetectedCoachAlertEvent[] }>>;
}

/** In-memory queue: local-file dev mode and tests (single process only). */
export function createMemoryBackend(): QueueBackend & { size(): number } {
  const rows = new Map<string, { due: string; events: DetectedCoachAlertEvent[] }>();
  return {
    async enqueue(traineeId, events, dueAtIso) {
      const cur = rows.get(traineeId);
      rows.set(traineeId, { due: cur && cur.due < dueAtIso ? cur.due : dueAtIso, events: [...(cur?.events ?? []), ...events].slice(-40) });
    },
    async claimDue(nowIso, limit) {
      const due = [...rows.entries()].filter(([, r]) => r.due <= nowIso).sort((a, b) => (a[1].due < b[1].due ? -1 : 1)).slice(0, limit);
      for (const [id] of due) rows.delete(id);
      return due.map(([traineeId, r]) => ({ traineeId, events: r.events }));
    },
    size: () => rows.size,
  };
}

const supabaseBackend: QueueBackend = {
  async enqueue(traineeId, events, dueAtIso) {
    if (!supabase) throw new Error('Supabase unavailable');
    const { error } = await supabase.rpc('enqueue_coach_alert', { p_trainee_id: traineeId, p_events: events, p_due_at: dueAtIso });
    if (error) throw new Error(error.message);
  },
  async claimDue(nowIso, limit) {
    if (!supabase) throw new Error('Supabase unavailable');
    const { data, error } = await supabase.rpc('claim_due_coach_alerts', { p_now: nowIso, p_limit: limit });
    if (error) throw new Error(error.message);
    return (Array.isArray(data) ? data : []).map((r: { trainee_id: string; events: DetectedCoachAlertEvent[] }) => ({
      traineeId: String(r.trainee_id),
      events: Array.isArray(r.events) ? r.events : [],
    }));
  },
};

type TraineeLoader = (id: string) => Promise<TraineeProfile | null>;
let loaderOverride: TraineeLoader | null = null;
export function setCoachTraineeLoaderForTests(fn: TraineeLoader | null): void {
  loaderOverride = fn;
}

let backendOverride: QueueBackend | null = null;
let memoryBackend: ReturnType<typeof createMemoryBackend> | null = null;
export function setCoachAlertBackendForTests(b: QueueBackend | null): void {
  backendOverride = b;
}
function backend(): QueueBackend {
  if (backendOverride) return backendOverride;
  if (isSupabaseConfigured && supabase) return supabaseBackend;
  return (memoryBackend ??= createMemoryBackend());
}

/** Merges the events of one pending alert: drops exact repeats and shortens long runs of the same kind. */
export function compactAlertEvents(events: DetectedCoachAlertEvent[]): DetectedCoachAlertEvent[] {
  const seen = new Set<string>();
  const byType = new Map<string, DetectedCoachAlertEvent[]>();
  for (const e of events) {
    if (!e || typeof e.text !== 'string') continue;
    const key = `${e.type}|${e.date}|${e.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    byType.set(e.type, [...(byType.get(e.type) ?? []), e]);
  }
  const out: DetectedCoachAlertEvent[] = [];
  for (const list of byType.values()) {
    out.push(...list.slice(0, MAX_PER_TYPE));
    if (list.length > MAX_PER_TYPE) {
      out.push({ ...list[0], text: `ועוד ${list.length - MAX_PER_TYPE} עדכונים`, date: list[list.length - 1].date });
    }
  }
  return out;
}

/** Queues (or, with batching off / on a queue failure, sends right away) the alerts of one trainee save. Never throws. */
export async function enqueueCoachAlerts(params: {
  trainee: TraineeProfile;
  events: DetectedCoachAlertEvent[];
  source: CoachAlertSource;
  origin?: string;
  now?: Date;
}): Promise<void> {
  const { trainee, events, source, origin } = params;
  if (!events.length) return;
  const send = () => notifier({ trainee, events, origin }).catch((e) => console.error('[coachAlertQueue] send failed', e));
  if (!coachAlertBatchingEnabled()) return send();
  const now = params.now ?? new Date();
  try {
    await backend().enqueue(trainee.id, events, new Date(now.getTime() + COACH_ALERT_DELAY_MS[source]).toISOString());
  } catch (e) {
    console.warn('[coachAlertQueue] enqueue failed, sending now', e instanceof Error ? e.message : e);
    return send(); // fail open: a late alert beats a lost one
  }
  // Opportunistic: anything already due (e.g. the minute task is not running) goes out now.
  await flushDueCoachAlerts({ now, limit: 20 }).catch(() => undefined);
}

/** Sends every pending alert that is due, one merged push per trainee. */
export async function flushDueCoachAlerts(opts: { now?: Date; limit?: number } = {}): Promise<{ claimed: number; sent: number }> {
  const now = opts.now ?? new Date();
  const claimed = await backend().claimDue(now.toISOString(), opts.limit ?? 50);
  let sent = 0;
  const load: TraineeLoader =
    loaderOverride ??
    (async (id) => (await import('@/lib/serverStore')).getSingleTraineeWindowFromServer(id, '9999-12-31', '9999-12-31'));
  for (const row of claimed) {
    try {
      const trainee = await load(row.traineeId);
      if (!trainee) continue;
      const events = compactAlertEvents(row.events);
      if (events.length === 0) continue;
      await notifier({ trainee, events });
      sent++;
    } catch (e) {
      console.error('[coachAlertQueue] flush failed for one trainee', e instanceof Error ? e.message : e);
    }
  }
  return { claimed: claimed.length, sent };
}
