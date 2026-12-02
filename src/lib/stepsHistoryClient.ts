/**
 * Browser-side loader for `GET /api/steps/history` with a small in-memory cache and in-flight
 * de-duplication, so toggling week/month, remounting the chart or opening it twice never costs
 * more than one request per trainee every few minutes.
 */
import { STEPS_HISTORY_MAX_DAYS, decodeStepsHistory, type StepsChartDay } from '@/lib/stepsHistory';

export const STEPS_HISTORY_TTL_MS = 5 * 60 * 1000;

type FetchLike = (input: string, init?: { credentials?: 'same-origin'; cache?: 'no-store' }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

const cache = new Map<string, { at: number; days: Map<string, StepsChartDay> }>();
const inflight = new Map<string, Promise<Map<string, StepsChartDay>>>();

export function clearStepsHistoryCache() {
  cache.clear();
  inflight.clear();
}

/**
 * `traineeId` is sent to the server only for coach/admin previews. `cacheKey` is the identity of whose
 * data this is (always the trainee id, also for a trainee's own view), so a second user on the same
 * browser can never be served the first user's cached history.
 */
export function loadStepsHistory(
  traineeId?: string,
  opts: { cacheKey?: string; force?: boolean; now?: () => number; fetchImpl?: FetchLike } = {}
): Promise<Map<string, StepsChartDay>> {
  const now = opts.now ?? Date.now;
  const key = opts.cacheKey || traineeId || 'self';
  const hit = cache.get(key);
  if (!opts.force && hit && now() - hit.at < STEPS_HISTORY_TTL_MS) return Promise.resolve(hit.days);
  const pending = inflight.get(key);
  if (pending) return pending;

  const doFetch: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const qs = `days=${STEPS_HISTORY_MAX_DAYS}${traineeId ? `&traineeId=${encodeURIComponent(traineeId)}` : ''}`;
  const p = doFetch(`/api/steps/history?${qs}`, { credentials: 'same-origin', cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) throw new Error(`steps history ${res.status}`);
      const days = decodeStepsHistory(await res.json());
      cache.set(key, { at: now(), days }); // failures are never cached
      return days;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, p);
  return p;
}
