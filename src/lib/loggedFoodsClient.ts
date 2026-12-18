/**
 * Browser side of the logged-food search ("every food I ever logged").
 *
 * Cost model (Vercel FOT / function invocations / DB):
 * - The index is cached in localStorage per viewer + trainee, so opening the drawer or typing never hits the network.
 * - At most one revalidation every LOGGED_FOODS_TTL_MS per trainee, sent with `since=<stamp>`: an unchanged diary
 *   answers with a few bytes and the database does not rebuild anything.
 * - In-flight requests are shared, so several drawers / remounts never send two requests.
 * - The server answer REPLACES the cached index (never merged): a food removed from the diary leaves the search.
 * - After a save the app adds the new items locally (addLoggedItemsToCache), so they are searchable at once, offline too.
 */
import {
  addItemsToLoggedFoodIndex,
  parseLoggedFoodIndex,
  type LoggedFoodEntry,
} from '@/lib/loggedFoodIndex';
import type { UserFoodHistoryItem } from '@/types/nutrition';

export const LOGGED_FOODS_TTL_MS = 15 * 60 * 1000;
const KEY_PREFIX = 'spot_logged_foods_v1:';

export interface LoggedFoodsCache {
  stamp: string;
  fetchedAt: number;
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
    const value: LoggedFoodsCache = { stamp: parsed.stamp, fetchedAt: parsed.fetchedAt, items: parseLoggedFoodIndex(parsed.items) };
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
  if (cached?.stamp) qs.set('since', cached.stamp);
  const url = `/api/food/logged${qs.toString() ? `?${qs}` : ''}`;

  const p = doFetch(url, { credentials: 'same-origin', cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) return cached;
      const body = (await res.json()) as { stamp?: unknown; unchanged?: unknown; items?: unknown; unavailable?: unknown };
      // RPC not deployed / DB hiccup: keep what we have and try again after the TTL
      if (body?.unavailable) {
        const kept: LoggedFoodsCache = cached ? { ...cached, fetchedAt: now() } : { stamp: '', fetchedAt: now(), items: [] };
        memory.set(key, kept);
        return kept;
      }
      const stamp = typeof body?.stamp === 'string' ? body.stamp : '';
      if (body?.unchanged === true && cached) {
        const fresh = { ...cached, fetchedAt: now() };
        writeCache(viewerId, traineeId, fresh);
        return fresh;
      }
      const fresh: LoggedFoodsCache = { stamp, fetchedAt: now(), items: parseLoggedFoodIndex(body?.items) };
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
 * Optimistic add after a meal is saved. The stamp is kept: the next revalidation sees a changed row and replaces the
 * whole index with the server's, so a local guess never outlives the TTL.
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
