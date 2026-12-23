import type { ConflictItemLite, ConflictServerDetail } from './conflictDetail';
import { coachConflictKey, recentCoachConflictChoice, rememberCoachConflictChoice } from './coachConflictDecision';
import type { DailyLog, LoggedMealEntry, TraineeProfile } from '../types/nutrition';

export type OutboxActorRole = 'admin' | 'coach' | 'trainee';

export interface OfflineOutboxItem {
  id: string;
  actorUserId: string;
  actorRole: OutboxActorRole;
  traineeId: string;
  date: string;
  mealSlotId?: string;
  action: 'patch-day-metrics' | 'upsert-meal-slot';
  payload: Record<string, unknown>;
  queuedAt: number;
  label?: string;
  /**
   * What the user last saw of the meal before this edit (display only, never sent to the server): lets the
   * conflict dialog show "what was before" even when the question is asked much later, from the queue.
   */
  conflictBase?: { items: ConflictItemLite[]; mealTime?: string };
  status: 'pending' | 'dead_letter';
  attempts: number;
  serverFailures: number;
  lastAttemptAt?: number;
  nextRetryAt?: number;
  lastError?: string;
}

export type MealConflictCode =
  | 'MEAL_EDITED_BY_COACH'
  | 'MEAL_EDITED_BY_TRAINEE'
  | 'MEAL_EDITED_BY_OTHER_COACH'
  | 'MEAL_EDITED_ON_OTHER_DEVICE';

const MEAL_CONFLICT_CODES = new Set<string>([
  'MEAL_EDITED_BY_COACH',
  'MEAL_EDITED_BY_TRAINEE',
  'MEAL_EDITED_BY_OTHER_COACH',
  'MEAL_EDITED_ON_OTHER_DEVICE',
]);

export interface FlushOfflineOutboxResult {
  synced: number;
  remaining: number;
  deadLetterCount: number;
  earliestNextRetryAt: number | null;
  deferredToOtherTab?: boolean;
  reconcileNeeded?: boolean;
}

const DB_NAME = 'spot_offline_outbox_db_v1';
const STORE_NAME = 'outbox_items';
const FALLBACK_LS_KEY = 'spot_offline_outbox_fallback_v1';
const OUTBOX_BROADCAST_CHANNEL = 'spot_outbox_channel_v1';
const OUTBOX_LOCK_NAME = 'spot_offline_outbox_flush_v1';
const MAX_OUTBOX_ITEMS = 40;
const MAX_ITEM_JSON_BYTES = 1_200_000;
const MAX_SERVER_RETRIES = 6;
const IDB_OPEN_TIMEOUT_MS = 2500;
const OUTBOX_ITEM_REQUEST_TIMEOUT_MS = 15_000;

let activeFlushPromise: Promise<FlushOfflineOutboxResult> | null = null;
let inFlightItemId: string | null = null;
const claimedItemIds = new Set<string>();

/**
 * While the caller that created a queued item is itself waiting for the user (conflict dialog), the flush must
 * leave that item alone: otherwise both paths would act on the same answer. Returns the release function.
 */
export function claimOutboxItem(id: string): () => void {
  claimedItemIds.add(id);
  return () => {
    claimedItemIds.delete(id);
  };
}

/** One storage operation must never stall the whole outbox (a hung IndexedDB transaction used to). */
export const STORAGE_OP_TIMEOUT_MS = 20_000;

/**
 * Serialises storage operations. An operation that does not settle within `timeoutMs` is abandoned:
 * the queue moves on and the caller gets `undefined` (callers treat that as "not done / empty").
 */
export function createStorageMutex(timeoutMs: number = STORAGE_OP_TIMEOUT_MS, now: () => number = Date.now) {
  let chain: Promise<unknown> = Promise.resolve();
  return function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    const guarded = () =>
      new Promise<T | undefined>((resolve, reject) => {
        const startedAt = now();
        let rearmed = false;
        const arm = (): ReturnType<typeof setTimeout> =>
          setTimeout(() => {
            // The timer fired much later than asked: the page itself was frozen (blocking confirm dialog,
            // suspended tab), so give the operation one more full period before calling it hung.
            if (!rearmed && now() - startedAt > timeoutMs * 1.5) {
              rearmed = true;
              timer = arm();
              return;
            }
            resolve(undefined);
          }, timeoutMs);
        let timer = arm();
        fn().then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          }
        );
      });
    const next = chain.then(guarded, guarded);
    chain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };
}

const withStorageMutex = createStorageMutex();

export function generateOutboxItemId(): string {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return `ob-${crypto.randomUUID()}`;
    }
  } catch {
    // ignore
  }
  return `ob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function getLaneKey(item: Pick<OfflineOutboxItem, 'traineeId' | 'date' | 'action' | 'mealSlotId'>): string {
  const slotPart =
    item.action === 'upsert-meal-slot'
      ? item.mealSlotId || 'slot'
      : '__day_metrics__';
  return `${item.traineeId}:${item.date}:${slotPart}`;
}

function normalizeStoredItem(raw: unknown): OfflineOutboxItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id : '';
  const traineeId = typeof r.traineeId === 'string' ? r.traineeId : '';
  const action =
    r.action === 'patch-day-metrics' || r.action === 'upsert-meal-slot'
      ? r.action
      : null;
  const payload =
    r.payload && typeof r.payload === 'object'
      ? (r.payload as Record<string, unknown>)
      : null;
  if (!id || !traineeId || !action || !payload) return null;

  const inferredDate =
    typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date)
      ? r.date
      : typeof payload.date === 'string'
      ? payload.date
      : '';
  const inferredSlot =
    typeof r.mealSlotId === 'string'
      ? r.mealSlotId
      : typeof payload.mealSlotId === 'string'
      ? payload.mealSlotId
      : undefined;
  const actorRole: OutboxActorRole =
    r.actorRole === 'admin' || r.actorRole === 'coach' || r.actorRole === 'trainee'
      ? r.actorRole
      : 'trainee';

  return {
    id,
    actorUserId: typeof r.actorUserId === 'string' ? r.actorUserId : '',
    actorRole,
    traineeId,
    date: inferredDate,
    ...(inferredSlot ? { mealSlotId: inferredSlot } : {}),
    action,
    payload,
    queuedAt: typeof r.queuedAt === 'number' && Number.isFinite(r.queuedAt) ? r.queuedAt : 0,
    ...(typeof r.label === 'string' ? { label: r.label } : {}),
    ...(r.conflictBase &&
    typeof r.conflictBase === 'object' &&
    Array.isArray((r.conflictBase as { items?: unknown }).items)
      ? {
          conflictBase: {
            ...(r.conflictBase as OfflineOutboxItem['conflictBase']),
            // display-only data from local storage: drop anything that is not an item object
            items: ((r.conflictBase as { items: unknown[] }).items).filter(
              (it): it is ConflictItemLite => Boolean(it) && typeof it === 'object'
            ),
          } as NonNullable<OfflineOutboxItem['conflictBase']>,
        }
      : {}),
    status: r.status === 'dead_letter' ? 'dead_letter' : 'pending',
    attempts: typeof r.attempts === 'number' && r.attempts >= 0 ? r.attempts : 0,
    serverFailures:
      typeof r.serverFailures === 'number' && r.serverFailures >= 0
        ? r.serverFailures
        : 0,
    ...(typeof r.lastAttemptAt === 'number' ? { lastAttemptAt: r.lastAttemptAt } : {}),
    ...(typeof r.nextRetryAt === 'number' ? { nextRetryAt: r.nextRetryAt } : {}),
    ...(typeof r.lastError === 'string' ? { lastError: r.lastError } : {}),
  };
}

function openOutboxDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window) || !window.indexedDB) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (db) {
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore
          }
        };
      }
      resolve(db);
    };

    const timer = setTimeout(() => finish(null), IDB_OPEN_TIMEOUT_MS);

    try {
      const req = window.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          }
        } catch {
          // ignore
        }
      };
      req.onsuccess = () => finish(req.result);
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function readLsFallback(): OfflineOutboxItem[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(FALLBACK_LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeStoredItem)
      .filter((it): it is OfflineOutboxItem => it !== null);
  } catch {
    return [];
  }
}

const evictionListeners = new Set<(droppedPending: number) => void>();

/**
 * Called when queued changes that were NOT yet synced had to be dropped (local storage full or the
 * queue cap reached). The UI shows a notice with the same notification component as the other outbox notices.
 */
export function subscribeOutboxEvictions(cb: (droppedPending: number) => void): () => void {
  evictionListeners.add(cb);
  return () => {
    evictionListeners.delete(cb);
  };
}

function emitOutboxEvicted(droppedPending: number): void {
  if (droppedPending <= 0) return;
  for (const cb of Array.from(evictionListeners)) {
    try {
      cb(droppedPending);
    } catch {
      // a listener must never break storage handling
    }
  }
}

/** Which item to drop first when the fallback store is full: already-failed (dead-letter) items, then the oldest. */
export function pickOutboxEvictionVictim(items: OfflineOutboxItem[]): OfflineOutboxItem | undefined {
  const ordered = [...items].sort((a, b) => a.queuedAt - b.queuedAt);
  return ordered.find((it) => it.status === 'dead_letter') ?? ordered[0];
}

function writeLsFallback(items: OfflineOutboxItem[]): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    if (items.length === 0) {
      window.localStorage.removeItem(FALLBACK_LS_KEY);
      return true;
    }
    let candidate = [...items].sort((a, b) => a.queuedAt - b.queuedAt);
    let dropped = 0;
    let droppedPending = 0;
    const dropOne = () => {
      const victim = pickOutboxEvictionVictim(candidate);
      candidate = candidate.filter((it) => it !== victim);
      dropped += 1;
      if (victim && victim.status !== 'dead_letter') droppedPending += 1;
    };
    while (candidate.length > MAX_OUTBOX_ITEMS) dropOne();
    while (candidate.length > 0) {
      try {
        window.localStorage.setItem(FALLBACK_LS_KEY, JSON.stringify(candidate));
        if (dropped > 0) {
          console.warn(`[offlineOutbox] storage full: dropped ${dropped} queued item(s)`);
        }
        emitOutboxEvicted(droppedPending);
        return true;
      } catch {
        // Quota pressure: evict failed items first, then the oldest
        dropOne();
      }
    }
    return false;
  } catch {
    return false;
  }
}

function notifyOutboxChanged(): void {
  if (typeof window === 'undefined') return;
  try {
    if ('BroadcastChannel' in window) {
      const ch = new window.BroadcastChannel(OUTBOX_BROADCAST_CHANNEL);
      ch.postMessage({ type: 'outbox_changed', at: Date.now() });
      ch.close();
    }
  } catch {
    // ignore Safari private / unsupported contexts
  }
}

export function subscribeOfflineOutboxChanges(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  let ch: BroadcastChannel | null = null;
  try {
    if ('BroadcastChannel' in window) {
      ch = new window.BroadcastChannel(OUTBOX_BROADCAST_CHANNEL);
      ch.onmessage = () => onChange();
    }
  } catch {
    ch = null;
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key === FALLBACK_LS_KEY) onChange();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    try {
      ch?.close();
    } catch {
      // ignore
    }
    window.removeEventListener('storage', onStorage);
  };
}

async function readAllMergedUnsafe(): Promise<{
  db: IDBDatabase | null;
  idbItems: OfflineOutboxItem[];
  lsItems: OfflineOutboxItem[];
  merged: OfflineOutboxItem[];
}> {
  const db = await openOutboxDb();
  let idbItems: OfflineOutboxItem[] = [];
  if (db) {
    idbItems = await new Promise<OfflineOutboxItem[]>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const getAllReq = store.getAll();
        getAllReq.onsuccess = () => {
          const rows = Array.isArray(getAllReq.result)
            ? getAllReq.result
                .map(normalizeStoredItem)
                .filter((it): it is OfflineOutboxItem => it !== null)
            : [];
          resolve(rows);
        };
        getAllReq.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }
  const lsItems = readLsFallback();
  const byId = new Map<string, OfflineOutboxItem>();
  for (const item of lsItems) {
    byId.set(item.id, item);
  }
  for (const item of idbItems) {
    byId.set(item.id, item);
  }
  const merged = Array.from(byId.values()).sort(
    (a, b) => (a.queuedAt || 0) - (b.queuedAt || 0)
  );
  return { db, idbItems, lsItems, merged };
}

function closeQuietly(db: IDBDatabase | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // ignore
  }
}

export async function getOfflineOutboxItems(
  filter?:
    | string
    | {
        actorUserId?: string;
        traineeId?: string;
        includeDeadLetter?: boolean;
      }
): Promise<OfflineOutboxItem[]> {
  if (typeof window === 'undefined') return [];
  const opts =
    typeof filter === 'string' ? { traineeId: filter } : filter || {};

  return withStorageMutex(async () => {
    const { db, merged } = await readAllMergedUnsafe();
    closeQuietly(db);
    return merged.filter((it) => {
      if (opts.actorUserId && it.actorUserId && it.actorUserId !== opts.actorUserId) {
        return false;
      }
      if (opts.actorUserId && !it.actorUserId) {
        return false;
      }
      if (opts.traineeId && it.traineeId !== opts.traineeId) {
        return false;
      }
      if (opts.includeDeadLetter === false && it.status === 'dead_letter') {
        return false;
      }
      return true;
    });
  }).then((items) => items ?? []);
}

function mergeCoalescedPayload(
  existing: OfflineOutboxItem,
  incoming: OfflineOutboxItem
): Record<string, unknown> {
  if (incoming.action === 'patch-day-metrics') {
    const oldPatch =
      existing.payload?.patch && typeof existing.payload.patch === 'object'
        ? (existing.payload.patch as Record<string, unknown>)
        : {};
    const newPatch =
      incoming.payload?.patch && typeof incoming.payload.patch === 'object'
        ? (incoming.payload.patch as Record<string, unknown>)
        : {};
    // the OLDEST edit's base is what the server held before both: the merged patch is a change against it
    // (water 17 -> 18 -> 19 sent as base 17 / 19, not base 18 / 19, which would drop a cup)
    const oldBase =
      existing.payload?.base && typeof existing.payload.base === 'object'
        ? (existing.payload.base as Record<string, unknown>)
        : undefined;
    const newBase =
      incoming.payload?.base && typeof incoming.payload.base === 'object'
        ? (incoming.payload.base as Record<string, unknown>)
        : undefined;
    const mergedBase = oldBase || newBase ? { ...(newBase || {}), ...(oldBase || {}) } : undefined;
    const { base: _incomingBase, ...incomingRest } = incoming.payload || {};
    void _incomingBase;
    return {
      ...incomingRest,
      patch: { ...oldPatch, ...newPatch },
      ...(mergedBase ? { base: mergedBase } : {}),
    };
  }
  return incoming.payload;
}

export async function enqueueOfflineOutboxItem(input: {
  id?: string;
  actorUserId: string;
  actorRole: OutboxActorRole;
  traineeId: string;
  date: string;
  mealSlotId?: string;
  action: 'patch-day-metrics' | 'upsert-meal-slot';
  payload: Record<string, unknown>;
  queuedAt?: number;
  label?: string;
  conflictBase?: OfflineOutboxItem['conflictBase'];
}): Promise<boolean> {
  if (typeof window === 'undefined' || !input.actorUserId || !input.traineeId) {
    return false;
  }

  const record: OfflineOutboxItem = {
    id: input.id || generateOutboxItemId(),
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    traineeId: input.traineeId,
    date: input.date,
    ...(input.mealSlotId ? { mealSlotId: input.mealSlotId } : {}),
    action: input.action,
    payload: input.payload,
    queuedAt: input.queuedAt ?? Date.now(),
    ...(input.label ? { label: input.label } : {}),
    ...(input.conflictBase ? { conflictBase: input.conflictBase } : {}),
    status: 'pending',
    attempts: 0,
    serverFailures: 0,
  };

  const ok = await withStorageMutex(async () => {
    const { db, lsItems, merged } = await readAllMergedUnsafe();

    const coalesceTarget = merged.find(
      (it) =>
        it.status === 'pending' &&
        it.id !== inFlightItemId &&
        !claimedItemIds.has(it.id) &&
        it.actorUserId === record.actorUserId &&
        it.traineeId === record.traineeId &&
        it.action === record.action &&
        it.date === record.date &&
        (it.action !== 'upsert-meal-slot' || it.mealSlotId === record.mealSlotId) &&
        // a day patch that was already sent may have been applied (only its answer was lost): water goes in as a
        // change against its base, so folding a new edit into it would count the first change twice on replay
        (it.action !== 'patch-day-metrics' || !(it.attempts > 0))
    );

    const finalRecord: OfflineOutboxItem = coalesceTarget
      ? {
          ...record,
          payload: mergeCoalescedPayload(coalesceTarget, record),
          // the OLDEST queued edit started from what the user really saw; keep that as the base
          ...((coalesceTarget.conflictBase || record.conflictBase)
            ? { conflictBase: coalesceTarget.conflictBase || record.conflictBase }
            : {}),
        }
      : record;

    try {
      const serializedLen = JSON.stringify(finalRecord.payload || {}).length;
      if (serializedLen > MAX_ITEM_JSON_BYTES) {
        closeQuietly(db);
        return false;
      }
    } catch {
      closeQuietly(db);
      return false;
    }

    const idsToDelete: string[] = [];
    if (coalesceTarget) {
      idsToDelete.push(coalesceTarget.id);
    }

    const afterCoalesce = merged.filter((it) => it.id !== coalesceTarget?.id && it.id !== finalRecord.id);
    if (afterCoalesce.length >= MAX_OUTBOX_ITEMS) {
      const deadLetters = afterCoalesce.filter((it) => it.status === 'dead_letter');
      const pendings = afterCoalesce.filter((it) => it.status !== 'dead_letter');
      const evictCandidates = [...deadLetters, ...pendings];
      const toRemove = evictCandidates.slice(
        0,
        afterCoalesce.length - MAX_OUTBOX_ITEMS + 1
      );
      for (const old of toRemove) {
        idsToDelete.push(old.id);
      }
      emitOutboxEvicted(toRemove.filter((old) => old.status !== 'dead_letter').length);
    }

    if (db) {
      const idbOk = await new Promise<boolean>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          // Migrate any LS fallback items into IDB inside same transaction
          for (const lsItem of lsItems) {
            if (!idsToDelete.includes(lsItem.id) && lsItem.id !== finalRecord.id) {
              store.put(lsItem);
            }
          }
          for (const delId of idsToDelete) {
            store.delete(delId);
          }
          store.put(finalRecord);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
      closeQuietly(db);
      if (idbOk) {
        if (lsItems.length > 0) writeLsFallback([]);
        return true;
      }
    } else {
      closeQuietly(db);
    }

    const delSet = new Set(idsToDelete);
    const nextLs = [
      ...merged.filter((x) => !delSet.has(x.id) && x.id !== finalRecord.id),
      finalRecord,
    ];
    return writeLsFallback(nextLs);
  });

  if (ok) notifyOutboxChanged();
  return Boolean(ok);
}

async function updateOutboxItemMetadata(
  updated: OfflineOutboxItem
): Promise<void> {
  await withStorageMutex(async () => {
    const { db, lsItems } = await readAllMergedUnsafe();
    if (db) {
      const idbOk = await new Promise<boolean>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).put(updated);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
      closeQuietly(db);
      if (idbOk) {
        if (lsItems.some((x) => x.id === updated.id)) {
          writeLsFallback(lsItems.filter((x) => x.id !== updated.id));
        }
        return;
      }
    } else {
      closeQuietly(db);
    }
    const nextLs = [...lsItems.filter((x) => x.id !== updated.id), updated];
    writeLsFallback(nextLs);
  });
  notifyOutboxChanged();
}

export async function removeOfflineOutboxItem(id: string): Promise<void> {
  if (typeof window === 'undefined' || !id) return;
  await withStorageMutex(async () => {
    const db = await openOutboxDb();
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).delete(id);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
      closeQuietly(db);
    }
    const curLs = readLsFallback();
    if (curLs.some((it) => it.id === id)) {
      writeLsFallback(curLs.filter((it) => it.id !== id));
    }
  });
  notifyOutboxChanged();
}

export async function clearOfflineOutbox(actorUserId?: string): Promise<void> {
  if (typeof window === 'undefined') return;
  await withStorageMutex(async () => {
    if (!actorUserId) {
      const db = await openOutboxDb();
      if (db) {
        await new Promise<void>((resolve) => {
          try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          tx.onabort = () => resolve();
          } catch {
            resolve();
          }
        });
        closeQuietly(db);
      }
      writeLsFallback([]);
      return;
    }

    const { db, lsItems, merged } = await readAllMergedUnsafe();
    const toDelete = merged.filter((it) => it.actorUserId === actorUserId);
    if (db && toDelete.length > 0) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          for (const item of toDelete) store.delete(item.id);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    }
    closeQuietly(db);
    if (lsItems.some((it) => it.actorUserId === actorUserId)) {
      writeLsFallback(lsItems.filter((it) => it.actorUserId !== actorUserId));
    }
  });
  notifyOutboxChanged();
}

export async function pruneOutboxItemsNotOwnedBy(actorUserId: string): Promise<number> {
  if (typeof window === 'undefined' || !actorUserId) return 0;
  let removed = 0;
  await withStorageMutex(async () => {
    const { db, lsItems, merged } = await readAllMergedUnsafe();
    const foreign = merged.filter((it) => it.actorUserId !== actorUserId);
    removed = foreign.length;
    if (db && foreign.length > 0) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          for (const item of foreign) store.delete(item.id);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    }
    closeQuietly(db);
    if (lsItems.some((it) => it.actorUserId !== actorUserId)) {
      writeLsFallback(lsItems.filter((it) => it.actorUserId === actorUserId));
    }
  });
  if (removed > 0) notifyOutboxChanged();
  return removed;
}

export async function retryDeadLetterOutboxItems(actorUserId: string): Promise<number> {
  if (typeof window === 'undefined' || !actorUserId) return 0;
  let resetCount = 0;
  await withStorageMutex(async () => {
    const { db, lsItems, merged } = await readAllMergedUnsafe();
    const deadItems = merged.filter(
      (it) => it.actorUserId === actorUserId && it.status === 'dead_letter'
    );
    resetCount = deadItems.length;
    if (resetCount === 0) {
      closeQuietly(db);
      return;
    }
    const revived: OfflineOutboxItem[] = deadItems.map((it) => ({
      ...it,
      id: generateOutboxItemId(),
      status: 'pending',
      serverFailures: 0,
      nextRetryAt: undefined,
      lastError: undefined,
    }));
    let wroteIdb = false;
    if (db) {
      wroteIdb = await new Promise<boolean>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          for (const old of deadItems) store.delete(old.id);
          for (const item of revived) store.put(item);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
    }
    closeQuietly(db);
    if (lsItems.length > 0 || !wroteIdb) {
      const deadIds = new Set(deadItems.map((d) => d.id));
      writeLsFallback(
        wroteIdb
          ? lsItems.filter((it) => !deadIds.has(it.id))
          : [...lsItems.filter((it) => !deadIds.has(it.id)), ...revived]
      );
    }
  });
  if (resetCount > 0) notifyOutboxChanged();
  return resetCount;
}

export async function discardDeadLetterOutboxItems(actorUserId: string): Promise<number> {
  if (typeof window === 'undefined' || !actorUserId) return 0;
  let removed = 0;
  await withStorageMutex(async () => {
    const { db, lsItems, merged } = await readAllMergedUnsafe();
    const deadItems = merged.filter(
      (it) => it.actorUserId === actorUserId && it.status === 'dead_letter'
    );
    removed = deadItems.length;
    if (removed === 0) {
      closeQuietly(db);
      return;
    }
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          for (const old of deadItems) store.delete(old.id);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    }
    closeQuietly(db);
    if (lsItems.length > 0) {
      const deadIds = new Set(deadItems.map((d) => d.id));
      writeLsFallback(lsItems.filter((it) => !deadIds.has(it.id)));
    }
  });
  if (removed > 0) notifyOutboxChanged();
  return removed;
}

async function runWithCrossTabLock<T>(
  fn: () => Promise<T>,
  onDeferred: () => Promise<T>
): Promise<T> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.locks &&
    typeof navigator.locks.request === 'function'
  ) {
    try {
      return await navigator.locks.request(
        OUTBOX_LOCK_NAME,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) {
            return onDeferred();
          }
          return fn();
        }
      );
    } catch {
      return fn();
    }
  }
  return fn();
}

function computeRetryDelayMs(
  serverFailures: number,
  retryAfterHeader?: string | null
): number {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(60_000, Math.max(1000, secs * 1000));
    }
  }
  const base = 1500 * Math.pow(2, Math.max(0, Math.min(serverFailures - 1, 5)));
  const jitter = Math.floor(Math.random() * 600);
  return Math.min(60_000, base + jitter);
}

export function flushOfflineOutbox(opts?: {
  actorUserId?: string;
  ignoreBackoff?: boolean;
  fetchFn?: typeof fetch;
  onSyncedOne?: (item: OfflineOutboxItem) => void;
  onPermanentReject?: (item: OfflineOutboxItem, errorMsg: string) => void;
  onDeadLetter?: (item: OfflineOutboxItem, errorMsg: string) => void;
  onAuthRejected?: (status: number, body: { code?: string; error?: string } | null) => void;
  /**
   * The other side (coach <-> trainee) changed the meal after the queued change was made (HTTP 412
   * MEAL_EDITED_BY_COACH / MEAL_EDITED_BY_TRAINEE). 'keep_mine' resends it with an explicit override;
   * 'take_theirs' (default) drops it and reports it; 'defer' (nobody is looking at the app) keeps it queued
   * untouched for a later flush.
   */
  onEditConflict?: (
    item: OfflineOutboxItem,
    info: {
      code: MealConflictCode;
      eventId: string;
      /** The stored version and the other side's edits, from the 412 answer. */
      detail?: ConflictServerDetail | null;
    }
  ) => Promise<'keep_mine' | 'take_theirs' | 'defer'> | 'keep_mine' | 'take_theirs' | 'defer';
  /** A conflict was resolved: the version that was not chosen is now saved in the meal history. */
  onConflictResolved?: (item: OfflineOutboxItem, outcome: 'kept_mine' | 'took_theirs', code: MealConflictCode) => void;
}): Promise<FlushOfflineOutboxResult> {
  if (typeof window === 'undefined') {
    return Promise.resolve({
      synced: 0,
      remaining: 0,
      deadLetterCount: 0,
      earliestNextRetryAt: null,
    });
  }
  if (!opts?.actorUserId) {
    return Promise.resolve({
      synced: 0,
      remaining: 0,
      deadLetterCount: 0,
      earliestNextRetryAt: null,
    });
  }
  if (activeFlushPromise) {
    return activeFlushPromise;
  }

  const actorUserId = opts.actorUserId;
  const doFetch = opts.fetchFn || fetch;

  activeFlushPromise = runWithCrossTabLock<FlushOfflineOutboxResult>(
    async () => {
      const initialItems = await getOfflineOutboxItems({
        actorUserId,
        includeDeadLetter: true,
      });
      const pendingItems = initialItems.filter((i) => i.status === 'pending');
      const deadCount = initialItems.filter((i) => i.status === 'dead_letter').length;

      if (pendingItems.length === 0) {
        return {
          synced: 0,
          remaining: 0,
          deadLetterCount: deadCount,
          earliestNextRetryAt: null,
        };
      }
      if (typeof window.navigator !== 'undefined' && window.navigator.onLine === false) {
        return {
          synced: 0,
          remaining: pendingItems.length,
          deadLetterCount: deadCount,
          earliestNextRetryAt: null,
        };
      }

      let synced = 0;
      let deadLetterCount = deadCount;
      let reconcileNeeded = false;
      const blockedLanes = new Set<string>();

      for (const item of pendingItems) {
        if (typeof window.navigator !== 'undefined' && window.navigator.onLine === false) {
          break;
        }
        const lane = getLaneKey(item);
        if (blockedLanes.has(lane)) {
          continue;
        }
        if (claimedItemIds.has(item.id)) {
          // the save path that queued it is waiting for the user's answer right now
          blockedLanes.add(lane);
          continue;
        }
        const now = Date.now();
        if (!opts.ignoreBackoff && item.nextRetryAt && item.nextRetryAt > now) {
          blockedLanes.add(lane);
          continue;
        }

        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl
          ? setTimeout(() => ctrl.abort(), OUTBOX_ITEM_REQUEST_TIMEOUT_MS)
          : null;
        inFlightItemId = item.id;

        try {
          let overrideSent = false;
          let resolvedConflictCode: MealConflictCode | null = null;
          let res = await doFetch('/api/data', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Idempotency-Key': item.id,
            },
            credentials: 'same-origin',
            signal: ctrl?.signal,
            body: JSON.stringify(item.payload),
          });

          if (res.status === 412) {
            const conflict = (await res.clone().json().catch(() => null)) as {
              code?: string;
              conflictEventId?: string;
              detail?: ConflictServerDetail | null;
            } | null;
            if (conflict?.code && MEAL_CONFLICT_CODES.has(conflict.code)) {
              resolvedConflictCode = conflict.code as MealConflictCode;
              const decisionKey = coachConflictKey(
                item.traineeId,
                item.date,
                item.mealSlotId || String(item.payload?.mealSlotId || ''),
                String(conflict.conflictEventId || '')
              );
              let choice: 'keep_mine' | 'take_theirs' | 'defer' =
                recentCoachConflictChoice(decisionKey) ?? 'take_theirs';
              if (!recentCoachConflictChoice(decisionKey)) {
                let answered = false;
                try {
                  const answer = await opts.onEditConflict?.(item, {
                    code: conflict.code as MealConflictCode,
                    eventId: String(conflict.conflictEventId || ''),
                    detail: conflict.detail ?? null,
                  });
                  answered = answer !== undefined;
                  choice = answer ?? 'take_theirs';
                } catch {
                  choice = 'take_theirs';
                }
                // only a real answer from the user is remembered, never a default or a failed dialog
                if (answered && choice !== 'defer') rememberCoachConflictChoice(decisionKey, choice);
              }
              if (choice === 'defer') {
                blockedLanes.add(lane);
                continue;
              }
              if (choice === 'keep_mine') {
                overrideSent = true;
                // own timeout: the user may have taken a while to answer
                const retryCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
                const retryTimer = retryCtrl
                  ? setTimeout(() => retryCtrl.abort(), OUTBOX_ITEM_REQUEST_TIMEOUT_MS)
                  : null;
                try {
                  res = await doFetch('/api/data', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'X-Idempotency-Key': item.id,
                    },
                    credentials: 'same-origin',
                    signal: retryCtrl?.signal,
                    body: JSON.stringify({ ...item.payload, overrideConcurrentEdit: true }),
                  });
                } finally {
                  if (retryTimer) clearTimeout(retryTimer);
                }
              } else {
                // "take theirs": the user's version is saved in the meal history on the server (nothing else
                // changes there), and only then is the queued copy dropped. If that cannot be done now the item
                // stays queued and the remembered answer finishes the job on the next flush.
                const discardCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
                const discardTimer = discardCtrl
                  ? setTimeout(() => discardCtrl.abort(), OUTBOX_ITEM_REQUEST_TIMEOUT_MS)
                  : null;
                let recorded = false;
                try {
                  const dres = await doFetch('/api/data', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'X-Idempotency-Key': item.id,
                    },
                    credentials: 'same-origin',
                    signal: discardCtrl?.signal,
                    body: JSON.stringify({ ...item.payload, discardConflictingEdit: true }),
                  });
                  recorded = dres.ok;
                } catch {
                  recorded = false;
                } finally {
                  if (discardTimer) clearTimeout(discardTimer);
                }
                blockedLanes.add(lane); // later queued edits of the same meal were built on top of the set-aside version
                if (!recorded) {
                  // try again in a while instead of on every flush (the item never counts as dead: nothing is lost)
                  await updateOutboxItemMetadata({
                    ...item,
                    attempts: item.attempts + 1,
                    lastAttemptAt: Date.now(),
                    nextRetryAt: Date.now() + 30_000,
                    lastError: 'שמירת הגרסה שלך בהיסטוריה ממתינה לחיבור',
                  });
                  continue;
                }
                await removeOfflineOutboxItem(item.id);
                reconcileNeeded = true;
                try {
                  opts?.onConflictResolved?.(item, 'took_theirs', conflict.code as MealConflictCode);
                } catch {
                  // a callback error must not break the flush
                }
                continue;
              }
            }
          }

          if (res.ok) {
            if (overrideSent) {
              reconcileNeeded = true; // learn the other side's events so the next save is not stale
              try {
                if (resolvedConflictCode) opts?.onConflictResolved?.(item, 'kept_mine', resolvedConflictCode);
              } catch {
                // a callback error must not break the flush
              }
            }
            try {
              await removeOfflineOutboxItem(item.id);
            } catch {
              // the server already applied it (idempotency key); a later flush replays harmlessly
            }
            synced += 1;
            try {
              opts?.onSyncedOne?.(item);
            } catch {
              // a callback error must not turn a successful sync into a "network failure"
            }
            continue;
          }

          if (res.status === 401 || res.status === 403) {
            const parsed = (await res.clone().json().catch(() => null)) as {
              code?: string;
              error?: string;
            } | null;
            if (
              res.status === 401 ||
              parsed?.code === 'SESSION_REVOKED' ||
              parsed?.code === 'ACCOUNT_BLOCKED'
            ) {
              opts?.onAuthRejected?.(res.status, parsed);
              break;
            }
          }

          const isRetryableHttp =
            res.status === 408 ||
            res.status === 409 ||
            res.status === 429 ||
            res.status === 500 ||
            res.status === 502 ||
            res.status === 503 ||
            res.status === 504;

          const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
          const msg = errBody?.error || `הסנכרון נכשל (HTTP ${res.status})`;

          if (isRetryableHttp) {
            const nextFailures = item.serverFailures + 1;
            if (nextFailures >= MAX_SERVER_RETRIES) {
              const deadItem: OfflineOutboxItem = {
                ...item,
                status: 'dead_letter',
                attempts: item.attempts + 1,
                serverFailures: nextFailures,
                lastAttemptAt: Date.now(),
                nextRetryAt: undefined,
                lastError: msg,
              };
              await updateOutboxItemMetadata(deadItem);
              deadLetterCount += 1;
              reconcileNeeded = true;
              opts?.onDeadLetter?.(deadItem, msg);
              continue;
            }

            const delayMs = computeRetryDelayMs(
              nextFailures,
              res.headers?.get?.('Retry-After')
            );
            const backoffItem: OfflineOutboxItem = {
              ...item,
              attempts: item.attempts + 1,
              serverFailures: nextFailures,
              lastAttemptAt: Date.now(),
              nextRetryAt: Date.now() + delayMs,
              lastError: msg,
            };
            await updateOutboxItemMetadata(backoffItem);
            blockedLanes.add(lane);
            if (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 429) {
              break;
            }
            continue;
          }

          // Permanent 4xx rejection (400 / 403 date blocked / 404 / 413)
          await removeOfflineOutboxItem(item.id);
          reconcileNeeded = true;
          opts?.onPermanentReject?.(item, msg);
        } catch {
          // Pure network outage / timeout: preserve item without burning serverFailures budget
          const netItem: OfflineOutboxItem = {
            ...item,
            attempts: item.attempts + 1,
            lastAttemptAt: Date.now(),
            nextRetryAt: Date.now() + 5000,
            lastError: 'הרשת או החיבור לשרת נקטעו זמנית',
          };
          await updateOutboxItemMetadata(netItem);
          break;
        } finally {
          inFlightItemId = null;
          if (timer) clearTimeout(timer);
        }
      }

      const afterItems = await getOfflineOutboxItems({
        actorUserId,
        includeDeadLetter: true,
      });
      const remainingPending = afterItems.filter((i) => i.status === 'pending');
      const nextRetries = remainingPending
        .map((i) => i.nextRetryAt)
        .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));

      return {
        synced,
        remaining: remainingPending.length,
        deadLetterCount: afterItems.filter((i) => i.status === 'dead_letter').length,
        earliestNextRetryAt:
          nextRetries.length > 0 ? Math.min(...nextRetries) : null,
        reconcileNeeded,
      };
    },
    async () => {
      const items = await getOfflineOutboxItems({
        actorUserId,
        includeDeadLetter: true,
      });
      const remainingPending = items.filter((i) => i.status === 'pending');
      const nextRetries = remainingPending
        .map((i) => i.nextRetryAt)
        .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
      return {
        synced: 0,
        remaining: remainingPending.length,
        deadLetterCount: items.filter((i) => i.status === 'dead_letter').length,
        earliestNextRetryAt:
          nextRetries.length > 0 ? Math.min(...nextRetries) : null,
        deferredToOtherTab: true,
      };
    }
  ).finally(() => {
    activeFlushPromise = null;
  });

  return activeFlushPromise;
}

/**
 * משחזר שינויים מקומיים שעדיין ממתינים בתור האופליין מעל הנתונים שחזרו מהשרת,
 * כדי שטעינה חוזרת או פולינג רקע לא ידרסו עריכות שעוד לא סונכרנו לענן.
 */
export function applyPendingOutboxOverlayToTrainees(
  trainees: TraineeProfile[],
  outboxItems: OfflineOutboxItem[],
  actorUserId?: string
): TraineeProfile[] {
  if (!Array.isArray(trainees) || trainees.length === 0 || !Array.isArray(outboxItems) || outboxItems.length === 0) {
    return trainees;
  }

  const relevant = [...outboxItems]
    .filter(
      (it) =>
        it.status === 'pending' &&
        (!actorUserId || it.actorUserId === actorUserId) &&
        Boolean(it.date)
    )
    .sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0));

  if (relevant.length === 0) return trainees;

  const itemsByTrainee = new Map<string, OfflineOutboxItem[]>();
  for (const it of relevant) {
    const arr = itemsByTrainee.get(it.traineeId) || [];
    arr.push(it);
    itemsByTrainee.set(it.traineeId, arr);
  }

  let changedAny = false;
  const nextList = trainees.map((t) => {
    const queue = itemsByTrainee.get(t.id);
    if (!queue || queue.length === 0) return t;

    changedAny = true;
    const nextLogs: Record<string, DailyLog> = { ...(t.logs || {}) };

    for (const item of queue) {
      const dateKey = item.date;
      const curDay: DailyLog = nextLogs[dateKey] || {
        date: dateKey,
        dayType: 'workout',
        waterCups: 0,
        waterGoal: 12,
        weightKg: t.currentWeight,
        meals: {},
      };

      if (item.action === 'patch-day-metrics') {
        const patch =
          item.payload?.patch && typeof item.payload.patch === 'object'
            ? (item.payload.patch as Record<string, unknown>)
            : {};
        const nextDay: DailyLog = { ...curDay };
        for (const [k, val] of Object.entries(patch)) {
          if (val === null || val === undefined) {
            delete (nextDay as unknown as Record<string, unknown>)[k];
          } else {
            (nextDay as unknown as Record<string, unknown>)[k] = val;
          }
        }
        nextLogs[dateKey] = nextDay;
      } else if (item.action === 'upsert-meal-slot') {
        const slotId =
          item.mealSlotId ||
          (typeof item.payload?.mealSlotId === 'string' ? item.payload.mealSlotId : '');
        const meal =
          item.payload?.meal && typeof item.payload.meal === 'object'
            ? (item.payload.meal as LoggedMealEntry)
            : null;
        if (slotId && meal) {
          const prevSlot = curDay.meals?.[slotId];
          nextLogs[dateKey] = {
            ...curDay,
            meals: {
              ...(curDay.meals || {}),
              [slotId]: {
                ...meal,
                ...(meal.photoStore === undefined && prevSlot?.photoStore
                  ? { photoStore: prevSlot.photoStore }
                  : {}),
                ...(meal.history === undefined && prevSlot?.history
                  ? { history: prevSlot.history }
                  : {}),
              },
            },
          };
        }
      }
    }

    return {
      ...t,
      logs: nextLogs,
    };
  });

  return changedAny ? nextList : trainees;
}
