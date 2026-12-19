/**
 * Browser side of the logged-food search ("every food I ever logged").
 *
 * Cost model (Vercel FOT / function invocations / DB):
 * - The index is cached in localStorage per viewer + trainee, so opening the drawer or typing never hits the network.
 * - At most one revalidation every LOGGED_FOODS_TTL_MS per trainee, sent with `since=<stamp>`. The stamp is a hash of
 *   the list's content, so writes that do not touch it (steps, water, chat...) answer { unchanged } (a few bytes).
 * - With `delta=1` (while the last whole list is under a day old) a changed list comes as a delta: only the foods that
 *   changed, each rebuilt from all its rows. Once a day, and whenever the delta does not fit, the whole list replaces
 *   the cached index (never merged), so a food removed from the diary leaves the search.
 * - In-flight requests are shared, so several drawers / remounts never send two requests.
 * - After a save the app adds the new items locally (addLoggedItemsToCache), so they are searchable at once, offline too.
 */
import {
  addItemsToLoggedFoodIndex,
  applyLoggedFoodDelta,
  parseLoggedFoodIndex,
  type LoggedFoodEntry,
} from '@/lib/loggedFoodIndex';
import type { UserFoodHistoryItem } from '@/types/nutrition';

export const LOGGED_FOODS_TTL_MS = 15 * 60 * 1000;
const KEY_PREFIX = 'spot_logged_foods_v1:';

/** A delta is asked for only while the last whole list is younger than this (bounds any drift, e.g. a local guess). */
export const LOGGED_FOODS_FULL_REFRESH_MS = 24 * 60 * 60 * 1000;

export interface LoggedFoodsCache {
  stamp: string;
  fetchedAt: number;
  /** When the last whole list arrived (0 = unknown: the next answer must be a whole list). */
  fullAt?: number;
  items: LoggedFoodEntry[];
}

type FetchLike = (input: string, init?: { credentials?: 'same-origin'; cache?: 'no-store' }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

const memory = new Map<string, LoggedFoodsCache>();
const inflight = new Map<string, Promise<LoggedFoodsCache | null>>();

const storageKey = (viewerId: string, traineeId: string) => `${KEY_PREFIX}${viewerId}:${traineeId}`;

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readLoggedFoodsCache(viewerId: string, traineeId: string): LoggedFoodsCache | null {
  if (!viewerId || !traineeId) return null;
  const key = storageKey(viewerId, traineeId);
  const hit = memory.get(key);
  if (hit) return hit;
  try {
    const raw = storage()?.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LoggedFoodsCache>;
    if (typeof parsed?.stamp !== 'string' || typeof parsed?.fetchedAt !== 'number') return null;
    const value: LoggedFoodsCache = {
      stamp: parsed.stamp,
      fetchedAt: parsed.fetchedAt,
      fullAt: typeof parsed.fullAt === 'number' ? parsed.fullAt : 0,
      items: parseLoggedFoodIndex(parsed.items),
    };
    memory.set(key, value);
    return value;
  } catch {
    return null;
  }
}

function writeCache(viewerId: string, traineeId: string, value: LoggedFoodsCache) {
  const key = storageKey(viewerId, traineeId);
  memory.set(key, value);
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // quota / private mode: the in-memory copy still serves this session
  }
}

/** Logout: the list of what someone ate must not stay on a shared device. */
export function clearLoggedFoodsCache() {
  memory.clear();
  inflight.clear();
  const s = storage();
  if (!s) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k && k.startsWith(KEY_PREFIX)) keys.push(k);
    }
    for (const k of keys) s.removeItem(k);
  } catch {
    // ignore
  }
}

/**
 * Cached index, revalidated when older than the TTL (or when `force`). Resolves to the cache (possibly stale) when the
 * network fails, and to null only when nothing was ever loaded. `traineeId` is sent only for coach/admin previews.
 */
export function loadLoggedFoods(
  viewerId: string,
  traineeId: string,
  opts: { asCoach?: boolean; force?: boolean; now?: () => number; fetchImpl?: FetchLike } = {}
): Promise<LoggedFoodsCache | null> {
  if (!viewerId || !traineeId) return Promise.resolve(null);
  const now = opts.now ?? Date.now;
  const key = storageKey(viewerId, traineeId);
  const cached = readLoggedFoodsCache(viewerId, traineeId);
  if (cached && !opts.force && now() - cached.fetchedAt < LOGGED_FOODS_TTL_MS) return Promise.resolve(cached);
  const running = inflight.get(key);
  if (running) return running;

  const doFetch: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const qs = new URLSearchParams();
  if (opts.asCoach) qs.set('traineeId', traineeId);
  if (cached?.stamp) {
    qs.set('since', cached.stamp);
    if ((cached.fullAt || 0) > 0 && now() - (cached.fullAt || 0) < LOGGED_FOODS_FULL_REFRESH_MS) qs.set('delta', '1');
  }
  const url = `/api/food/logged${qs.toString() ? `?${qs}` : ''}`;

  const p = doFetch(url, { credentials: 'same-origin', cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) return cached;
      const body = (await res.json()) as {
        stamp?: unknown;
        unchanged?: unknown;
        items?: unknown;
        unavailable?: unknown;
        base?: unknown;
        upsert?: unknown;
        remove?: unknown;
      };
      // RPC not deployed / DB hiccup: keep what we have and try again after the TTL
      if (body?.unavailable) {
        const kept: LoggedFoodsCache = cached ? { ...cached, fetchedAt: now() } : { stamp: '', fetchedAt: now(), fullAt: 0, items: [] };
        memory.set(key, kept);
        return kept;
      }
      const stamp = typeof body?.stamp === 'string' ? body.stamp : '';
      if (body?.unchanged === true && cached) {
        const fresh = { ...cached, fetchedAt: now() };
        writeCache(viewerId, traineeId, fresh);
        return fresh;
      }
      if (typeof body?.base === 'string') {
        // a delta only applies on top of the version it was made from; otherwise ask for the whole list next time
        if (!cached || body.base !== cached.stamp || !Array.isArray(body.remove)) {
          const reset: LoggedFoodsCache = cached ? { ...cached, stamp: '', fullAt: 0, fetchedAt: 0 } : { stamp: '', fetchedAt: 0, fullAt: 0, items: [] };
          writeCache(viewerId, traineeId, reset);
          return reset;
        }
        const items = applyLoggedFoodDelta(cached.items, {
          upsert: parseLoggedFoodIndex(body.upsert),
          remove: body.remove.filter((k): k is string => typeof k === 'string'),
        });
        const next: LoggedFoodsCache = { ...cached, stamp, fetchedAt: now(), items };
        writeCache(viewerId, traineeId, next);
        return next;
      }
      const fresh: LoggedFoodsCache = { stamp, fetchedAt: now(), fullAt: now(), items: parseLoggedFoodIndex(body?.items) };
      writeCache(viewerId, traineeId, fresh);
      return fresh;
    })
    .catch(() => cached)
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, p);
  return p;
}

/**
 * Optimistic add after a meal is saved. The stamp is kept: the next revalidation brings the server's version of every
 * food the save touched (a delta for those keys, or the whole list), so the guess is replaced; one the server never
 * confirms lasts at most until the daily full refresh (LOGGED_FOODS_FULL_REFRESH_MS).
 */
export function addLoggedItemsToCache(viewerId: string, traineeId: string, date: string, items: unknown): LoggedFoodsCache | null {
  const cached = readLoggedFoodsCache(viewerId, traineeId);
  if (!cached) return null;
  const next = { ...cached, items: addItemsToLoggedFoodIndex(cached.items, date, items) };
  writeCache(viewerId, traineeId, next);
  return next;
}

export const LOGGED_FOOD_ID_PREFIX = 'logged:';
export const LOGGED_FOOD_CATEGORY = 'נרשם בעבר';

/** True for a search result that exists only in the trainee's diary (not a catalog product). */
export function isLoggedOnlyFood(item: { id?: string }): boolean {
  return typeof item.id === 'string' && item.id.startsWith(LOGGED_FOOD_ID_PREFIX);
}

/**
 * A logged food as a search result. The unit offered first is the portion eaten last time. Items matched to the
 * catalog keep the catalog id, so they merge with the catalog result instead of showing twice.
 */
export function loggedEntryToHistoryItem(e: LoggedFoodEntry): UserFoodHistoryItem {
  const grams = e.g > 0 ? e.g : 100;
  const lastUnitLabel = `כמו בפעם הקודמת (${Math.round(grams)} גרם)`;
  const [calories, protein, carbs, fat] = e.m;
  return {
    id: e.cid || `${LOGGED_FOOD_ID_PREFIX}${e.k}`,
    name: e.n,
    category: e.pn ? `${LOGGED_FOOD_CATEGORY} · מתוך ${e.pn}` : LOGGED_FOOD_CATEGORY,
    per100g: { calories, protein, carbs, fat },
    units: [
      { label: lastUnitLabel, grams },
      ...(Math.round(grams) !== 100 ? [{ label: '100 גרם', grams: 100 }] : []),
    ],
    foodKey: e.k,
    ...(e.cid ? { catalogId: e.cid } : {}),
    actionKind: 'logged',
    useCount: e.c,
    lastUsedAt: e.d,
    lastUnitLabel,
    lastGrams: grams,
  };
}
