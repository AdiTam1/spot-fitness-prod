/**
 * Diagnostic worker job (Hetzner, read-only): shows WHY a semantic saved-meal match does or does not happen.
 * 1. A cosine matrix of the given words (plus two unrelated controls as a baseline), embedded the way production does
 *    (normalized text, RETRIEVAL_QUERY) and, for comparison, as SEMANTIC_SIMILARITY.
 * 2. For each query, the real saved meals / personal foods ranked like production (savedMealEmbedText, 0.62 floor), next
 *    to two variants: title only, and the entry embedded as RETRIEVAL_DOCUMENT. That separates "the model does not see
 *    them as related" from "the threshold is too high" from "the text we embed (item names) dilutes the title".
 * 3. Experiments (same entries, same queries): (a) context template "מאכל: <text>" on both sides; (b) an English
 *    description written once per text by a Flash model, embedded instead of the Hebrew; (c) relative score: how far an
 *    entry stands above the median of all entries for that query (instead of an absolute floor).
 * Writes nothing (no cache rows). A few dozen embedding calls and one short Flash call per distinct text.
 */
import { FOOD_EMBEDDING_DIMS, GEMINI_EMBEDDING_MODEL, getGeminiEmbeddingApiKey } from '@/lib/foodSemanticEngine';
import { GEMINI_TEXT_MODELS } from '@/lib/geminiClient';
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

async function embed(text: string, taskType: TaskType, raw = false): Promise<Float32Array | null> {
  // Production embeds the normalized key (lowercase, punctuation removed), so do the same (raw: English descriptions).
  const key = raw ? text.trim().slice(0, 300) : embedKey(text);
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

const englishMemo = new Map<string, string | null>();

/** One short English description of a Hebrew food text, from the first Flash model that answers (temperature 0). */
async function englishOf(text: string): Promise<string | null> {
  const k = embedKey(text);
  if (englishMemo.has(k)) return englishMemo.get(k)!;
  const apiKey = getGeminiEmbeddingApiKey();
  const prompt =
    'Describe this Hebrew food or meal name in English in at most 15 words: what the dish or product is and its main ' +
    'ingredients. Answer with the description only, no quotes.\nName: ' + text.slice(0, 200);
  let out: string | null = null;
  for (const model of GEMINI_TEXT_MODELS) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0, maxOutputTokens: 60 } }),
    }).catch(() => null);
    if (!res?.ok) continue;
    const j = (await res.json().catch(() => null)) as { candidates?: { content?: { parts?: { text?: string }[] } }[] } | null;
    const t = j?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    if (t) {
      out = t.replace(/\s+/g, ' ').slice(0, 200);
      break;
    }
  }
  englishMemo.set(k, out);
  return out;
}

const median = (xs: number[]) => {
  const a = xs.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : 0;
};

const f2 = (n: number | null) => (n === null ? '  -  ' : n.toFixed(2));
const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length));

type Variant = 'prod' | 'ctx' | 'en';

async function embedVariant(text: string, v: Variant): Promise<Float32Array | null> {
  if (v === 'ctx') return embed(`מאכל: ${text}`, 'RETRIEVAL_QUERY');
  if (v === 'en') {
    const en = await englishOf(text);
    return en ? embed(en, 'RETRIEVAL_QUERY', true) : null;
  }
  return embed(text, 'RETRIEVAL_QUERY');
}

async function matrix(words: string[], taskType: TaskType, variant?: Variant): Promise<string[]> {
  const vecs: (Float32Array | null)[] = [];
  for (const w of words) vecs.push(variant ? await embedVariant(w, variant) : await embed(w, taskType));
  const title = variant === 'ctx' ? 'context template "מאכל: ..."' : variant === 'en' ? 'English description (Flash) then embedded' : taskType;
  const lines = [`-- ${title}${!variant && taskType === 'RETRIEVAL_QUERY' ? ' (what production uses)' : ''}`];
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
  // ---- 3. experiments
  out.push('', '== 3. Experiments');
  out.push(...(await matrix(words, 'RETRIEVAL_QUERY', 'ctx')), '');
  out.push(...(await matrix(words, 'RETRIEVAL_QUERY', 'en')), '');
  out.push('English descriptions used:');
  for (const w of words) out.push(`  ${pad(w, 14)} -> ${(await englishOf(w)) ?? '(none)'}`);

  if (opts.queries.length > 0) {
    const entries = await loadEntries(opts.traineeId);
    out.push('', 'Per query: score per variant, and +margin = score minus the median of all entries for that query (relative score).');
    out.push('A good variant puts the truly related entries clearly above the rest (big margin gap).');
    for (const q of opts.queries.slice(0, 5)) {
      const cols: Record<Variant, number[]> = { prod: [], ctx: [], en: [] };
      const qv: Record<Variant, Float32Array | null> = { prod: await embedVariant(q, 'prod'), ctx: await embedVariant(q, 'ctx'), en: await embedVariant(q, 'en') };
      const scored: { e: Entry; s: Record<Variant, number | null>; en: string | null }[] = [];
      for (const e of entries) {
        const s = {} as Record<Variant, number | null>;
        for (const v of ['prod', 'ctx', 'en'] as Variant[]) {
          const ev = await embedVariant(e.prodText, v);
          s[v] = qv[v] && ev ? cosine(qv[v]!, ev) : null;
          if (s[v] !== null) cols[v].push(s[v]!);
        }
        scored.push({ e, s, en: await englishOf(e.prodText) });
      }
      const med = { prod: median(cols.prod), ctx: median(cols.ctx), en: median(cols.en) };
      const m = (v: Variant, x: number | null) => (x === null ? '   -   ' : `${f2(x)} ${x - med[v] >= 0 ? '+' : '-'}${Math.abs(x - med[v]).toFixed(2)}`);
      out.push('', `query "${q}"  (en: ${(await englishOf(q)) ?? '-'})  medians prod ${f2(med.prod)} ctx ${f2(med.ctx)} en ${f2(med.en)}`);
      for (const r of [...scored].sort((a, b) => (b.s.en ?? -1) - (a.s.en ?? -1))) {
        out.push(`  ${pad(r.e.label, 34)} prod ${m('prod', r.s.prod)}  ctx ${m('ctx', r.s.ctx)}  en ${m('en', r.s.en)}   [${(r.en ?? '').slice(0, 60)}]`);
      }
    }
  }
  return out.join('\n');
}
