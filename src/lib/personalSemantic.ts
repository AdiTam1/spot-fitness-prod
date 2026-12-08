/**
 * Semantic (embedding) search over a trainee's own lists, for agents (MCP search_food) and the app (/api/food/search),
 * on the same vectors the app's catalog search uses:
 * - the public catalog: the query vector goes into the hybrid SQL search (lexical + vector, RRF), like /api/food/search;
 * - the trainee's own saved meals and personal foods: ranked in memory by cosine similarity to the query, next to a plain
 *   name match, so "שייק בוקר" finds a preset called "השייק של הבוקר" or one made of milk, banana and protein powder.
 *
 * Costs: a query or preset text already embedded is read from the shared DB cache (no AI call). A new text costs one
 * Gemini embedding call, charged to the trainee's `food_search_embed` quota (the same quota the app's search uses), and at
 * most MAX_NEW_EMBEDS_PER_CALL per search; the rest are embedded on later searches. Nothing here changes the size of the
 * MCP answer (Vercel transfer): vectors never leave the server.
 * Privacy: preset titles and item names are embedded through the same server-side cache as search queries (the cache
 * table is service-role only); no other user can read them.
 */
import { consumeRoleRateLimit } from '@/lib/roleRateLimit';
import { getCachedQueryEmbeddingTextSql, getOrCreateQueryEmbeddingText } from '@/lib/supabase';
import { normalizeSemanticQueryText } from '@/lib/foodSynonyms';
import { matchesByStem } from '@/lib/hebrewMatch';

export const MAX_NEW_EMBEDS_PER_CALL = 4;
/** How long a search waits for the query vector before answering with the lexical results only. */
const QUERY_VECTOR_BUDGET_MS = 1800;
/**
 * Cosine floor for a personal entry that does NOT match by name. A judgement value for the 768-dim Gemini text embeddings
 * (unrelated food texts sit around 0.4-0.55); the answer carries the score so the agent can judge borderline matches.
 */
export const MIN_SEMANTIC_SCORE = 0.62;

type VectorSource = {
  cached: (text: string) => Promise<string | null>;
  create: (text: string) => Promise<string | null>;
};
const realSource: VectorSource = {
  cached: (text) => getCachedQueryEmbeddingTextSql(text),
  create: async (text) => (await getOrCreateQueryEmbeddingText(text, { allowGeminiCall: true })).vectorText,
};
let source: VectorSource = realSource;
/** Test seam: an in-memory embedding source (no DB, no Gemini). Pass null to restore the real one. */
export function setVectorSourceForTests(s: VectorSource | null): void {
  source = s ?? realSource;
  ramVectors.clear();
}

/** Per-instance memory of parsed vectors (warm serverless instances skip the DB cache read). */
const ramVectors = new Map<string, { v: Float32Array; lit: string }>();
const RAM_MAX = 2000;

function parseVector(text: string | null): Float32Array | null {
  if (!text) return null;
  const parts = text.replace(/^\[|\]$/g, '').split(',');
  if (parts.length < 16) return null;
  const v = new Float32Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    const n = Number(parts[i]);
    if (!Number.isFinite(n)) return null;
    v[i] = n;
  }
  return v;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

function remember(key: string, v: Float32Array, lit: string) {
  if (ramVectors.size >= RAM_MAX) ramVectors.delete(ramVectors.keys().next().value as string);
  ramVectors.set(key, { v, lit });
}

type Budget = { traineeId: string; newLeft: number; quota: Promise<boolean> | null };

/** Called concurrently for many entries: the slot is taken synchronously and the quota is checked once per search. */
async function mayCreate(b: Budget): Promise<boolean> {
  if (b.newLeft <= 0) return false;
  b.newLeft -= 1;
  if (!b.quota) {
    b.quota = consumeRoleRateLimit({ id: b.traineeId, role: 'trainee' }, 'food_search_embed')
      .then((rl) => Boolean(rl.allowed))
      .catch(() => false);
  }
  return b.quota;
}

async function vectorFor(text: string, b: Budget, allowCreate: boolean): Promise<{ v: Float32Array; lit: string } | null> {
  const key = embedKey(text);
  if (key.length < 2) return null;
  const hit = ramVectors.get(key);
  if (hit) return hit;
  try {
    let lit = await source.cached(key);
    let v = parseVector(lit);
    if (!v && allowCreate && (await mayCreate(b))) {
      lit = await source.create(key);
      v = parseVector(lit);
    }
    if (!v || !lit) return null;
    remember(key, v, lit);
    return { v, lit };
  } catch {
    return null;
  }
}

/**
 * The ONE text a saved meal / personal food is embedded under, shared by the app search, MCP and the worker backfill so
 * the same entry always hits the same cache row (title up to 90 chars, the first 12 item names up to 60 chars each).
 */
export function savedMealEmbedText(title: string, itemNames: readonly string[]): string {
  return `${String(title || '').slice(0, 90)} | ${itemNames.slice(0, 12).map((n) => String(n || '').slice(0, 60)).join(', ')}`;
}
/** Same text from item names that are already cut and joined the same way (the get_trainee_saved_meal_texts RPC). */
export function savedMealEmbedTextFromJoined(title: string, joinedItemNames: string): string {
  return `${String(title || '').slice(0, 90)} | ${joinedItemNames}`;
}
export function customFoodEmbedText(name: string): string {
  return String(name || '').slice(0, 140);
}
/** The cache key of a text (what the DB cache row is stored under). */
export function embedKey(text: string): string {
  return normalizeSemanticQueryText(text).slice(0, 300);
}

export type SemanticSession = { budget: Budget; query: string };
export function semanticSession(traineeId: string, query: string): SemanticSession {
  return { budget: { traineeId, newLeft: MAX_NEW_EMBEDS_PER_CALL, quota: null }, query };
}

/** The query's vector as the SQL literal the hybrid catalog search takes, or null (lexical search only) within the time budget. */
export async function queryVectorLiteral(s: SemanticSession): Promise<{ literal: string; vec: Float32Array } | null> {
  const run = (async () => {
    const hit = await vectorFor(s.query, s.budget, true);
    return hit ? { literal: hit.lit, vec: hit.v } : null;
  })();
  return Promise.race([run, new Promise<null>((r) => setTimeout(() => r(null), QUERY_VECTOR_BUDGET_MS))]);
}

/** Name match by word stem ("קציצה" = "קציצות"), the same rule the app's saved-meal search uses (hebrewMatch.ts). */
export function nameMatches(query: string, text: string): boolean {
  return matchesByStem(query, text);
}

export type Ranked<T> = { entry: T; score: number; match: 'name' | 'semantic' | 'name+semantic' };

/**
 * Ranks the trainee's own entries (saved meals, personal foods) for a query: a name match always counts; without one an
 * entry needs MIN_SEMANTIC_SCORE. Entries are embedded through the cache; new ones only within the per-call budget.
 */
export async function rankPersonal<T>(s: SemanticSession, qvec: Float32Array | null, entries: T[], textOf: (e: T) => string, limit: number): Promise<Ranked<T>[]> {
  const out: Ranked<T>[] = [];
  const scored = await Promise.all(
    entries.map(async (entry) => {
      const text = textOf(entry);
      const byName = nameMatches(s.query, text);
      // only spend a new embedding on entries that could matter: name hits are in anyway, so embed the others first
      const hit = qvec ? await vectorFor(text, s.budget, !byName) : null;
      const sim = qvec && hit ? cosine(qvec, hit.v) : 0;
      return { entry, byName, sim };
    })
  );
  for (const { entry, byName, sim } of scored) {
    // name matches rank above semantic-only ones (score 1-2), and among themselves by similarity
    if (byName) out.push({ entry, score: 1 + sim, match: sim >= MIN_SEMANTIC_SCORE ? 'name+semantic' : 'name' });
    else if (sim >= MIN_SEMANTIC_SCORE) out.push({ entry, score: sim, match: 'semantic' });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * For the app's search box (/api/food/search): the trainee's saved meals that fit the query by name or meaning, as
 * ids + scores only (a few bytes in the answer). The app already matches names by stem on the phone; this adds the
 * meaning-level matches. [] when nothing fits, the texts are unavailable, or the time budget runs out.
 */
export async function savedMealMatchesForSearch(
  traineeId: string,
  query: string,
  loadTexts: (id: string) => Promise<{ id: string; title: string; itemNames: string }[] | null>,
  budgetMs = 2200
): Promise<{ id: string; score: number }[]> {
  const run = (async () => {
    const texts = await loadTexts(traineeId);
    if (!texts || texts.length === 0) return [];
    const s = semanticSession(traineeId, query);
    const qv = await queryVectorLiteral(s);
    const ranked = await rankPersonal(s, qv?.vec ?? null, texts, (e) => savedMealEmbedTextFromJoined(e.title, e.itemNames), 5);
    return ranked.map((r) => ({ id: r.entry.id, score: Math.round(r.score * 100) / 100 }));
  })().catch(() => [] as { id: string; score: number }[]);
  return Promise.race([run, new Promise<{ id: string; score: number }[]>((r) => setTimeout(() => r([]), budgetMs))]);
}
