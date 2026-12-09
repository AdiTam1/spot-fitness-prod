/**
 * Diagnostic worker job (Hetzner, read-only): shows WHY a semantic saved-meal match does or does not happen.
 * 1. A cosine matrix of the given words (plus two unrelated controls as a baseline), embedded the way production does
 *    (normalized text, RETRIEVAL_QUERY) and, for comparison, as SEMANTIC_SIMILARITY.
 * 2. For each query, the real saved meals / personal foods ranked like production (savedMealEmbedText, 0.62 floor), next
 *    to two variants: title only, and the entry embedded as RETRIEVAL_DOCUMENT. That separates "the model does not see
 *    them as related" from "the threshold is too high" from "the text we embed (item names) dilutes the title".
 * Writes nothing (no cache rows). A few dozen embedding calls per run.
 */
import { FOOD_EMBEDDING_DIMS, GEMINI_EMBEDDING_MODEL, getGeminiEmbeddingApiKey } from '@/lib/foodSemanticEngine';
import { MIN_SEMANTIC_SCORE, cosine, customFoodEmbedText, embedKey, savedMealEmbedText } from '@/lib/personalSemantic';
import { matchesByStem } from '@/lib/hebrewMatch';
import { getSingleTraineeWindowFromServer } from '@/lib/serverStore';
import { getCachedQueryEmbeddingTextSql, listActiveTraineeIdsPage } from '@/lib/supabase';
import type { TraineeProfile } from '@/types/nutrition';

type TaskType = 'RETRIEVAL_QUERY' | 'RETRIEVAL_DOCUMENT' | 'SEMANTIC_SIMILARITY';
const NO_DAYS = { from: '9999-12-31', to: '9999-12-31' };
const CONTROLS = ['שוקולד מריר', 'סלט ירקות'];
const MAX_ENTRIES = 60;

export interface EmbedCompareOptions {
  texts: string[];
  queries: string[];
  traineeId?: string;
}

const memo = new Map<string, Float32Array | null>();

async function embed(text: string, taskType: TaskType): Promise<Float32Array | null> {
  // Production embeds the normalized key (lowercase, punctuation removed), so do the same.
  const key = embedKey(text);
  const id = `${taskType}|${key}`;
  if (memo.has(id)) return memo.get(id)!;
  const apiKey = getGeminiEmbeddingApiKey();
  if (!apiKey || key.length < 2) return null;
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBEDDING_MODEL}:embedContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      model: `models/${GEMINI_EMBEDDING_MODEL}`,
      taskType,
      outputDimensionality: FOOD_EMBEDDING_DIMS,
      content: { parts: [{ text: key.slice(0, 220) }] },
    }),
  }).catch(() => null);
  let v: Float32Array | null = null;
  if (res?.ok) {
    const vals = ((await res.json()) as { embedding?: { values?: number[] } })?.embedding?.values;
    if (Array.isArray(vals) && vals.length === FOOD_EMBEDDING_DIMS) v = Float32Array.from(vals);
  } else if (res) {
    console.error(`[embed-compare] Gemini HTTP ${res.status} for "${key.slice(0, 40)}"`);
  }
  memo.set(id, v);
  await new Promise((r) => setTimeout(r, 80));
  return v;
}

const f2 = (n: number | null) => (n === null ? '  -  ' : n.toFixed(2));
const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length));

async function matrix(words: string[], taskType: TaskType): Promise<string[]> {
  const vecs = await Promise.all(words.map((w) => embed(w, taskType)));
  const lines = [`-- ${taskType}${taskType === 'RETRIEVAL_QUERY' ? ' (what production uses)' : ''}`];
  lines.push(pad('', 14) + words.map((w) => pad(w, 12)).join(''));
  words.forEach((w, i) => {
    lines.push(pad(w, 14) + words.map((_, j) => pad(vecs[i] && vecs[j] ? f2(cosine(vecs[i]!, vecs[j]!)) : '  -  ', 12)).join(''));
  });
  return lines;
}

type Entry = { kind: 'meal' | 'food'; label: string; prodText: string; titleText: string };

async function loadEntries(traineeId?: string): Promise<Entry[]> {
  const ids: string[] = [];
  if (traineeId) ids.push(traineeId);
  else {
    for (let offset = 0; ; offset += 500) {
      const page = await listActiveTraineeIdsPage(offset, 500);
      if (!page) break;
      ids.push(...page.ids);
      if (page.rows < 500) break;
    }
  }
  const out: Entry[] = [];
  for (const id of ids) {
    const t: TraineeProfile | null = await getSingleTraineeWindowFromServer(id, NO_DAYS.from, NO_DAYS.to).catch(() => null);
    if (!t) continue;
    for (const p of t.savedMeals || []) {
      if (!p?.id) continue;
      out.push({ kind: 'meal', label: String(p.title || ''), prodText: savedMealEmbedText(p.title, (p.items || []).map((i) => i?.name || '')), titleText: String(p.title || '') });
    }
    for (const c of t.customFoods || []) out.push({ kind: 'food', label: String(c?.name || ''), prodText: customFoodEmbedText(c?.name || ''), titleText: String(c?.name || '') });
    if (out.length >= MAX_ENTRIES) break;
  }
  // the same text in two trainees' lists is one entry
  const seen = new Set<string>();
  return out.filter((e) => (seen.has(embedKey(e.prodText)) ? false : (seen.add(embedKey(e.prodText)), true))).slice(0, MAX_ENTRIES);
}

export async function runEmbedCompare(opts: EmbedCompareOptions): Promise<string> {
  if (!getGeminiEmbeddingApiKey()) return 'GEMINI_API_KEY is not set in this container.';
  const words = [...opts.texts.slice(0, 10), ...CONTROLS];
  const out: string[] = [`model ${GEMINI_EMBEDDING_MODEL}, ${FOOD_EMBEDDING_DIMS} dims, threshold MIN_SEMANTIC_SCORE = ${MIN_SEMANTIC_SCORE}`, ''];
  out.push('== 1. Word similarity (last two columns are unrelated controls: the baseline)');
  out.push(...(await matrix(words, 'RETRIEVAL_QUERY')), '');
  out.push(...(await matrix(words, 'SEMANTIC_SIMILARITY')), '');

  if (opts.queries.length > 0) {
    const entries = await loadEntries(opts.traineeId);
    out.push(`== 2. Real entries ranked per query (${entries.length} entries${opts.traineeId ? ' of one trainee' : ', all active trainees'})`);
    out.push('prod = production text (title | item names), QUERY vs QUERY; title = title only; doc = production text as RETRIEVAL_DOCUMENT; cached = the cache row matches a fresh embedding');
    for (const q of opts.queries.slice(0, 5)) {
      const qv = await embed(q, 'RETRIEVAL_QUERY');
      if (!qv) {
        out.push(`query "${q}": could not embed`);
        continue;
      }
      const rows: { line: string; prod: number }[] = [];
      for (const e of entries) {
        const [pv, tv, dv] = await Promise.all([embed(e.prodText, 'RETRIEVAL_QUERY'), embed(e.titleText, 'RETRIEVAL_QUERY'), embed(e.prodText, 'RETRIEVAL_DOCUMENT')]);
        const prod = pv ? cosine(qv, pv) : null;
        const name = matchesByStem(q, e.prodText);
        const cachedLit = await getCachedQueryEmbeddingTextSql(embedKey(e.prodText));
        let cached = 'none';
        if (cachedLit && pv) {
          const cv = Float32Array.from(cachedLit.replace(/^\[|\]$/g, '').split(',').map(Number));
          cached = cosine(cv, pv) > 0.99 ? 'same' : `DIFFERENT (${f2(cosine(cv, pv))})`;
        }
        const verdict = name ? 'FOUND by name' : prod !== null && prod >= MIN_SEMANTIC_SCORE ? 'FOUND by meaning' : 'not found';
        rows.push({
          prod: prod ?? -1,
          line: `  ${pad(e.kind, 5)} ${pad(e.label, 34)} prod ${f2(prod)}  title ${f2(pv && tv ? cosine(qv, tv) : null)}  doc ${f2(dv ? cosine(qv, dv) : null)}  cached ${pad(cached, 16)} ${verdict}`,
        });
      }
      rows.sort((a, b) => b.prod - a.prod);
      out.push('', `query "${q}":`, ...rows.map((r) => r.line));
    }
  }
  return out.join('\n');
}
