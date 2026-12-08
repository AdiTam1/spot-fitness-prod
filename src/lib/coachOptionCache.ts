import type { DayType, LoggedFoodItem } from '@/types/nutrition';

const COACH_OPTION_CACHE_KEY = 'spot_coach_rec_option_cache_v1';
const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
let cloneNonce = 0;

export interface CachedCoachOptionAnalysis {
  items: LoggedFoodItem[];
  suggestedExtras?: LoggedFoodItem[];
  engine?: string;
  cachedAt: number;
}

export function buildCoachOptionCacheKey(
  traineeId: string | undefined,
  optionText: string,
  activeChipLabels?: string[],
  scope?: {
    mealSlotId?: string;
    dayType?: DayType;
    targetCalories?: number;
  }
): string {
  const normOpt = String(optionText || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  const chipsSig = Array.isArray(activeChipLabels) && activeChipLabels.length > 0
    ? [...activeChipLabels]
        .map((c) => String(c || '').trim().toLowerCase())
        .filter(Boolean)
        .sort()
        .join('|')
    : '';
  const slotSig = scope?.mealSlotId ? String(scope.mealSlotId).trim() : '';
  const daySig = scope?.dayType === 'rest' ? 'rest' : scope?.dayType === 'workout' ? 'workout' : '';
  const calSig =
    typeof scope?.targetCalories === 'number' && Number.isFinite(scope.targetCalories)
      ? String(Math.round(scope.targetCalories))
      : '';
  const scopeSig = slotSig || daySig || calSig ? `::${slotSig}:${daySig}:${calSig}` : '';
  return `${String(traineeId || 'anon').trim()}::${normOpt}::${chipsSig}${scopeSig}`;
}

function readCacheStore(): Record<string, CachedCoachOptionAnalysis> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(COACH_OPTION_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, CachedCoachOptionAnalysis>;
  } catch {
    return {};
  }
}

function writeCacheStore(store: Record<string, CachedCoachOptionAnalysis>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(COACH_OPTION_CACHE_KEY, JSON.stringify(store));
  } catch {
    // quota or private-mode ignore
  }
}

export function getCachedCoachOptionAnalysis(
  key: string,
  nowMs = Date.now()
): CachedCoachOptionAnalysis | null {
  if (!key) return null;
  const store = readCacheStore();
  const entry = store[key];
  if (!entry || !Array.isArray(entry.items) || entry.items.length === 0) {
    return null;
  }
  if (!entry.cachedAt || nowMs - entry.cachedAt > CACHE_TTL_MS) {
    delete store[key];
    writeCacheStore(store);
    return null;
  }
  return entry;
}

export function saveCachedCoachOptionAnalysis(
  key: string,
  payload: {
    items: LoggedFoodItem[];
    suggestedExtras?: LoggedFoodItem[];
    engine?: string;
  },
  nowMs = Date.now()
): void {
  if (!key || !Array.isArray(payload.items) || payload.items.length === 0) return;
  const store = readCacheStore();
  const pruned: Array<[string, CachedCoachOptionAnalysis]> = Object.entries(store).filter(
    ([k, v]) =>
      k !== key &&
      v &&
      Array.isArray(v.items) &&
      v.items.length > 0 &&
      typeof v.cachedAt === 'number' &&
      nowMs - v.cachedAt <= CACHE_TTL_MS
  );
  pruned.sort((a, b) => b[1].cachedAt - a[1].cachedAt);
  const nextStore: Record<string, CachedCoachOptionAnalysis> = {};
  nextStore[key] = {
    items: payload.items,
    ...(Array.isArray(payload.suggestedExtras) && payload.suggestedExtras.length > 0
      ? { suggestedExtras: payload.suggestedExtras }
      : {}),
    ...(payload.engine ? { engine: payload.engine } : {}),
    cachedAt: nowMs,
  };
  for (const [k, v] of pruned.slice(0, MAX_CACHE_ENTRIES - 1)) {
    nextStore[k] = v;
  }
  writeCacheStore(nextStore);
}

export function cloneCachedItemsWithFreshIds(
  items: LoggedFoodItem[],
  nowMs = Date.now()
): LoggedFoodItem[] {
  cloneNonce = (cloneNonce + 1) % 1000000;
  return items.map((it, idx) => ({
    ...it,
    id: `${String(it.id || 'opt').replace(/-c-\d+(?:-\d+)*$/, '')}-c-${nowMs}-${cloneNonce}-${idx}`,
  }));
}
