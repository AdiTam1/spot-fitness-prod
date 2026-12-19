/**
 * "Every food the trainee ever logged": one compact, deduplicated list built from the diary itself, so the search can
 * find a food eaten months ago (AI-recognised items, coach-added items, components of a dish and catalog picks alike).
 *
 * Where the work happens (Vercel FOT / memory): the diary is one big JSON per trainee (`trainees.logs`, also holding
 * chats and meal-history snapshots). It is NEVER loaded into a Vercel function for this: Postgres flattens and groups
 * it (`get_trainee_logged_foods` / `search_trainee_logged_foods`, migration 20261218, cached per trainee) and only the grouped rows leave the database. This module is
 * the one place for the rules applied on top of those rows, used by the API route, the app (optimistic adds) and MCP,
 * and it also holds the TypeScript flattening used in local-file mode and in tests, kept equal to the SQL one.
 *
 * What counts as a logged food: `logs.<YYYY-MM-DD>.meals.<slot>.items[]` and their `components[]` (two levels). NOT
 * meal-history snapshots (`history`, they hold deleted items), AI suggestions that were not accepted
 * (`aiSuggestedExtras`), items the coach removed (`pendingCoachDeletedItems`) or chat quotes.
 */
import { MAX_ITEM_GRAMS } from '@/lib/itemLimits';
import { matchesByStem, normalizeMatchText, stemWord } from '@/lib/hebrewMatch';

/** At most this many foods are kept per trainee (most recently eaten first). */
export const LOGGED_FOODS_MAX = 1500;
export const LOGGED_FOOD_NAME_MAX = 80;
/** Per-100 g plausibility: pure fat is 900 kcal; macros cannot weigh more than the food (+5 g rounding slack). */
export const LOGGED_FOOD_MAX_KCAL_PER_100G = 950;
export const LOGGED_FOOD_MAX_MACROS_PER_100G = 105;

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** One grouped row as the database (or the local flattening) returns it: values are those of the latest use. */
export interface LoggedFoodRow {
  name: string;
  catalogId: string | null;
  uses: number;
  lastDate: string;
  grams: number;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  unitLabel: string;
  source: string;
  /** Set when the latest use was a component of a dish: the dish's name. */
  parentName: string | null;
}

/** One food of the index, with short keys (it travels to the phone and is cached there). Macros are per 100 g. */
export interface LoggedFoodEntry {
  /** identity key: `c:<catalog id>` or `n:<normalized name>` */
  k: string;
  /** display name (latest spelling) */
  n: string;
  /** times logged */
  c: number;
  /** last date logged (YYYY-MM-DD) */
  d: string;
  /** grams of the latest use */
  g: number;
  /** per 100 g: [kcal, protein, carbs, fat] */
  m: [number, number, number, number];
  /** catalog id when the item was matched to the catalog */
  cid?: string;
  /** source of the latest use (catalog, ai-photo, ai-text, manual, barcode) */
  s?: string;
  /** dish name when the latest use was a component */
  pn?: string;
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : NaN;
};
const round1 = (n: number) => Math.round(n * 10) / 10;

export function cleanLoggedFoodName(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, LOGGED_FOOD_NAME_MAX) : '';
}

/** Coarse group key, the same as the SQL function's (lower-cased, spaces collapsed): the fine merge is in buildLoggedFoodIndex. */
export function coarseLoggedFoodKey(name: string, catalogId: string | null): string {
  return catalogId ? `c:${catalogId}` : `n:${name.toLowerCase()}`;
}

/** The identity of a food in the index: the catalog id when known, otherwise the normalized Hebrew name. */
export function loggedFoodKey(name: string, catalogId?: string | null): string {
  return catalogId ? `c:${catalogId}` : `n:${normalizeMatchText(name)}`;
}

type Occurrence = Omit<LoggedFoodRow, 'uses' | 'lastDate'> & { date: string; order: number };

/** Per-100 g values of one logged item (stored per100g, else derived from its macros and grams), or null when unusable. */
function occurrenceOf(raw: unknown, date: string, parentName: string | null, order: number): Occurrence | null {
  if (!raw || typeof raw !== 'object') return null;
  const it = raw as Record<string, unknown>;
  const name = cleanLoggedFoodName(it.name);
  if (!name || !/[^\d\s.,]/.test(name)) return null;
  const grams = num(it.grams);
  if (!(grams > 0 && grams <= MAX_ITEM_GRAMS)) return null;
  const per = (it.per100g && typeof it.per100g === 'object' ? it.per100g : null) as Record<string, unknown> | null;
  const mac = (it.macros && typeof it.macros === 'object' ? it.macros : null) as Record<string, unknown> | null;
  const pick = (k: string) => {
    const p = per ? num(per[k]) : NaN;
    if (Number.isFinite(p)) return p;
    const m = mac ? num(mac[k]) : NaN;
    return Number.isFinite(m) ? (m / grams) * 100 : NaN;
  };
  const calories = pick('calories');
  const protein = pick('protein');
  const carbs = pick('carbs');
  const fat = pick('fat');
  if (![calories, protein, carbs, fat].every((v) => Number.isFinite(v) && v >= 0)) return null;
  if (calories > LOGGED_FOOD_MAX_KCAL_PER_100G || protein + carbs + fat > LOGGED_FOOD_MAX_MACROS_PER_100G) return null;
  const catalogId = typeof it.matchedCatalogId === 'string' && it.matchedCatalogId.trim() ? it.matchedCatalogId.trim().slice(0, 120) : null;
  return {
    name,
    catalogId,
    grams: round1(grams),
    calories: round1(calories),
    protein: round1(protein),
    carbs: round1(carbs),
    fat: round1(fat),
    unitLabel: typeof it.unitLabel === 'string' ? it.unitLabel.slice(0, 40) : '',
    source: typeof it.source === 'string' ? it.source.slice(0, 20) : '',
    parentName,
    date,
    order,
  };
}

/** Every item and component of one list of meal items (two levels, like the app's dish -> components). */
export function occurrencesOfItems(items: unknown, date: string, startOrder = 0): Occurrence[] {
  const out: Occurrence[] = [];
  let order = startOrder;
  const list = Array.isArray(items) ? items : [];
  for (const raw of list) {
    const top = occurrenceOf(raw, date, null, order++);
    if (top) out.push(top);
    const parentName = cleanLoggedFoodName((raw as { name?: unknown } | null)?.name) || null;
    const comps = (raw as { components?: unknown } | null)?.components;
    for (const c of Array.isArray(comps) ? comps : []) {
      const o = occurrenceOf(c, date, parentName, order++);
      if (o) out.push(o);
      const inner = (c as { components?: unknown } | null)?.components;
      for (const cc of Array.isArray(inner) ? inner : []) {
        const oo = occurrenceOf(cc, date, cleanLoggedFoodName((c as { name?: unknown }).name) || parentName, order++);
        if (oo) out.push(oo);
      }
    }
  }
  return out;
}

function groupOccurrences(occ: Occurrence[]): LoggedFoodRow[] {
  const groups = new Map<string, { last: Occurrence; uses: number }>();
  for (const o of occ) {
    const key = coarseLoggedFoodKey(o.name, o.catalogId);
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { last: o, uses: 1 });
      continue;
    }
    g.uses += 1;
    if (o.date > g.last.date || (o.date === g.last.date && o.order > g.last.order)) g.last = o;
  }
  return Array.from(groups.values()).map(({ last, uses }) => {
    const { date, order: _order, ...rest } = last;
    void _order;
    return { ...rest, uses, lastDate: date };
  });
}

/**
 * The TypeScript twin of `get_trainee_logged_foods` (local-file mode, tests). Reads only dated days and only
 * `meals.*.items` (+ components): never history snapshots, suggestions or coach-removed items.
 */
export function loggedFoodRowsFromLogs(logs: unknown): LoggedFoodRow[] {
  if (!logs || typeof logs !== 'object') return [];
  const occ: Occurrence[] = [];
  let order = 0;
  for (const [date, day] of Object.entries(logs as Record<string, unknown>)) {
    if (!DATE_KEY_RE.test(date) || !day || typeof day !== 'object') continue;
    const meals = (day as { meals?: unknown }).meals;
    if (!meals || typeof meals !== 'object') continue;
    for (const meal of Object.values(meals as Record<string, unknown>)) {
      const items = meal && typeof meal === 'object' ? (meal as { items?: unknown }).items : undefined;
      const part = occurrencesOfItems(items, date, order);
      order += part.length + 1;
      occ.push(...part);
    }
  }
  return groupOccurrences(occ);
}

/** Newest first, then most used, then by key: deterministic, so the SQL and TypeScript paths build the same list. */
function compareEntries(a: LoggedFoodEntry, b: LoggedFoodEntry): number {
  if (a.d !== b.d) return a.d < b.d ? 1 : -1;
  if (a.c !== b.c) return b.c - a.c;
  return a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
}

const finiteOr0 = (v: unknown) => {
  const n = num(v);
  return Number.isFinite(n) ? n : 0;
};

/** Sanitises rows (they may come from an older SQL function or a hand-edited row) and merges them by identity. */
export function buildLoggedFoodIndex(rows: unknown[], max = LOGGED_FOODS_MAX): LoggedFoodEntry[] {
  const byKey = new Map<string, LoggedFoodEntry>();
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const name = cleanLoggedFoodName(r.name);
    const lastDate = typeof r.lastDate === 'string' && DATE_KEY_RE.test(r.lastDate) ? r.lastDate : '';
    const grams = finiteOr0(r.grams);
    const m: [number, number, number, number] = [r.calories, r.protein, r.carbs, r.fat].map((v) => round1(finiteOr0(v))) as [
      number,
      number,
      number,
      number,
    ];
    if (!name || !lastDate || !(grams > 0 && grams <= MAX_ITEM_GRAMS)) continue;
    if (m.some((v) => v < 0) || m[0] > LOGGED_FOOD_MAX_KCAL_PER_100G || m[1] + m[2] + m[3] > LOGGED_FOOD_MAX_MACROS_PER_100G) continue;
    const cid = typeof r.catalogId === 'string' && r.catalogId ? r.catalogId.slice(0, 120) : undefined;
    const k = loggedFoodKey(name, cid);
    if (k === 'n:') continue;
    const uses = Math.max(1, Math.round(finiteOr0(r.uses)) || 1);
    const entry: LoggedFoodEntry = {
      k,
      n: name,
      c: uses,
      d: lastDate,
      g: round1(grams),
      m,
      ...(cid ? { cid } : {}),
      ...(typeof r.source === 'string' && r.source ? { s: r.source.slice(0, 20) } : {}),
      ...(typeof r.parentName === 'string' && r.parentName ? { pn: cleanLoggedFoodName(r.parentName) } : {}),
    };
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, entry);
    } else {
      // the latest use gives the name and the values; the counts add up
      const newer = entry.d > prev.d ? entry : prev;
      byKey.set(k, { ...newer, c: prev.c + entry.c });
    }
  }
  return Array.from(byKey.values())
    .sort(compareEntries)
    .slice(0, Math.max(0, max));
}

/**
 * Adds the items just saved to a cached index (the app calls this after a save, so a food is findable at once and
 * offline). A later server answer (the whole list, or a delta that touches this key) replaces the guess; a guess the
 * server never confirms lives at most until the daily full refresh (loggedFoodsClient).
 */
export function addItemsToLoggedFoodIndex(index: LoggedFoodEntry[], date: string, items: unknown): LoggedFoodEntry[] {
  if (!DATE_KEY_RE.test(date)) return index;
  const added = buildLoggedFoodIndex(groupOccurrences(occurrencesOfItems(items, date)));
  if (added.length === 0) return index;
  const byKey = new Map(index.map((e) => [e.k, e]));
  for (const a of added) {
    const prev = byKey.get(a.k);
    byKey.set(a.k, prev ? { ...(a.d >= prev.d ? a : prev), c: prev.c + a.c } : a);
  }
  return Array.from(byKey.values())
    .sort(compareEntries)
    .slice(0, LOGGED_FOODS_MAX);
}

/** What changed since the client's version: entries to put in, keys to take out first (see applyLoggedFoodDelta). */
export interface LoggedFoodDelta {
  upsert: LoggedFoodEntry[];
  remove: string[];
}

/**
 * Turns the database's delta (get_trainee_logged_foods with p_delta) into index terms. The database sends, for every
 * food key that changed, ALL its current rows (`upsertRows`) and all its previous ones (`removedRows`, name +
 * catalogId), so each changed key is dropped and rebuilt from its rows: counts stay exact when rows share a key.
 */
export function loggedFoodDeltaFromRows(upsertRows: unknown[], removedRows: unknown[]): LoggedFoodDelta {
  const upsert = buildLoggedFoodIndex(Array.isArray(upsertRows) ? upsertRows : []);
  const remove = new Set(upsert.map((e) => e.k));
  for (const raw of Array.isArray(removedRows) ? removedRows : []) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const name = cleanLoggedFoodName(r.name);
    const cid = typeof r.catalogId === 'string' && r.catalogId ? r.catalogId.slice(0, 120) : null;
    if (!name && !cid) continue;
    remove.add(loggedFoodKey(name, cid));
  }
  return { upsert, remove: Array.from(remove) };
}

export function applyLoggedFoodDelta(index: LoggedFoodEntry[], delta: LoggedFoodDelta): LoggedFoodEntry[] {
  const drop = new Set(delta.remove);
  for (const e of delta.upsert) drop.add(e.k);
  return index
    .filter((e) => !drop.has(e.k))
    .concat(delta.upsert)
    .sort(compareEntries)
    .slice(0, LOGGED_FOODS_MAX);
}

/** Validates a cached/served list before use: anything malformed is dropped instead of crashing the search. */
export function parseLoggedFoodIndex(raw: unknown): LoggedFoodEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: LoggedFoodEntry[] = [];
  for (const e of raw.slice(0, LOGGED_FOODS_MAX)) {
    if (!e || typeof e !== 'object') continue;
    const x = e as Partial<LoggedFoodEntry>;
    if (typeof x.k !== 'string' || typeof x.n !== 'string' || typeof x.d !== 'string' || !DATE_KEY_RE.test(x.d)) continue;
    if (!Array.isArray(x.m) || x.m.length !== 4 || !x.m.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    if (typeof x.g !== 'number' || !(x.g > 0) || typeof x.c !== 'number') continue;
    out.push({
      k: x.k,
      n: x.n,
      c: x.c,
      d: x.d,
      g: x.g,
      m: x.m as LoggedFoodEntry['m'],
      ...(typeof x.cid === 'string' ? { cid: x.cid } : {}),
      ...(typeof x.s === 'string' ? { s: x.s } : {}),
      ...(typeof x.pn === 'string' ? { pn: x.pn } : {}),
    });
  }
  return out;
}

/**
 * Terms for the database pre-filter (`search_trainee_logged_foods`): the stem of every query word of 2+ letters.
 * Every entry searchLoggedFoods accepts contains each of them (a stem is the start of its word), so filtering by
 * "contains all terms" in SQL never drops a real match; the final ranking stays in searchLoggedFoods.
 */
export function loggedFoodSearchTerms(query: string): string[] {
  const out = new Set<string>();
  for (const w of normalizeMatchText(query).split(' ')) {
    if (w.length >= 2) out.add(stemWord(w));
  }
  return Array.from(out).slice(0, 8);
}

/**
 * Word-stem search over the index (MCP and any caller without the app's catalog scorer): best text match first, then
 * the most used, then the most recent.
 */
export function searchLoggedFoods(index: LoggedFoodEntry[], query: string, limit = 10): LoggedFoodEntry[] {
  const q = normalizeMatchText(query);
  if (q.length < 2) return [];
  const scored: Array<{ e: LoggedFoodEntry; s: number }> = [];
  for (const e of index) {
    const n = normalizeMatchText(e.n);
    let s = 0;
    if (n === q) s = 4;
    else if (n.startsWith(q)) s = 3;
    else if (` ${n} `.includes(` ${q} `)) s = 2;
    else if (matchesByStem(query, e.n)) s = 1;
    if (s > 0) scored.push({ e, s });
  }
  return scored
    .sort((a, b) => b.s - a.s || b.e.c - a.e.c || (a.e.d < b.e.d ? 1 : a.e.d > b.e.d ? -1 : 0))
    .slice(0, Math.max(0, limit))
    .map((x) => x.e);
}
