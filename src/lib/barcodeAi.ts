import { recordAiUsage } from '@/lib/aiUsageLog';
import { cleanGeminiKey } from '@/lib/geminiClient';
import { isValidMacroSet, mergeUniqueUnits } from '@/lib/scrapers/helpers';
import type { FoodUnit, MacroTargets } from '@/types/nutrition';

/**
 * Web-grounded AI lookup for a barcode (or a text search) that no catalog answers well.
 *
 * The model must SEARCH THE WEB (Gemini "Google Search" grounding) for the exact product behind the
 * digits / the words and read its nutrition per 100 g from a reliable page. Every candidate is then checked on
 * our side before anyone sees it:
 *   - "sourced": needs a cited page that Google's grounding metadata confirms AND the model's own
 *     statement that the barcode appears on that page; otherwise it is downgraded to "estimate";
 *   - numbers must be a valid macro set and roughly obey kcal = 4P + 4C + 9F, else the candidate is dropped;
 *   - "estimate" (the owner's second track) is clearly a guess and always shown as "השערת AI".
 * Nothing here is saved or trusted by itself; see aiBarcodeStore.ts for the trust rule.
 */

export type AiConfidence = 'sourced' | 'estimate';
/** 'barcode': a sourced answer must show the barcode on the cited page. 'text': a cited reliable page is enough. */
export type AiLookupMode = 'barcode' | 'text';

export interface AiCandidate {
  name: string;
  brand: string;
  category: string;
  per100g: MacroTargets;
  units: FoodUnit[];
  confidence: AiConfidence;
  sourceUrls: string[];
  note: string;
  /** Plausibility checks failed: kept for an admin to approve / edit / block instead of being dropped. */
  review?: { status: 'flagged'; reason: string };
}

export interface GroundingSource {
  uri: string;
  title: string;
}

/** `usageMetadata` of a generateContent answer (Gemini REST). */
export interface GeminiUsageMeta {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

/** One HTTP attempt against one model. */
export interface GroundedAttempt {
  model: string;
  ok: boolean;
  httpStatus?: number;
  durationMs: number;
  errorKind?: string;
  usage?: GeminiUsageMeta;
  searchQueries: string[];
  /** Pages the url_context tool actually retrieved (status SUCCESS). */
  urlsRetrieved?: string[];
  /** True when the request was sent with the url_context tool. */
  urlContext?: boolean;
  finishReason?: string;
}

export interface GroundedAnswer {
  text: string;
  sources: GroundingSource[];
  model?: string;
  attempts?: GroundedAttempt[];
  searchQueries?: string[];
  usage?: GeminiUsageMeta;
  finishReason?: string;
}

export type GroundedModelCall = (
  prompt: string
) => Promise<GroundedAnswer | { error: string; attempts?: GroundedAttempt[] }>;

export type AiResolveOutcome = 'found' | 'no_data' | 'error' | 'disabled';

/** What happened to each candidate the model returned (for the admin trace). */
export interface CandidateDecision {
  index: number;
  name: string;
  action: 'kept' | 'downgraded' | 'dropped' | 'flagged';
  confidence?: AiConfidence;
  reason?: string;
  calories?: number;
  macros?: string;
  citedUrls?: string[];
  groundedUrls?: string[];
}

/** Everything we know about one resolution, step by step (written to the AI trace). */
export interface AiResolveDetails {
  mode: AiLookupMode;
  prompt: string;
  answerText?: string;
  answerTruncated?: boolean;
  sources: GroundingSource[];
  searchQueries: string[];
  attempts: GroundedAttempt[];
  usage?: GeminiUsageMeta;
  finishReason?: string;
  parsedJson?: unknown;
  parsedOk: boolean;
  modelNoData?: boolean;
  rawCandidateCount: number;
  decisions: CandidateDecision[];
  durationMs: number;
}

export interface AiResolveResult {
  outcome: AiResolveOutcome;
  candidates: AiCandidate[];
  model?: string;
  reason?: string;
  details?: AiResolveDetails;
}

// ---------------------------------------------------------------- prompt

const SHARED_RULES = `STRICT RULES
- You MUST run Google searches before answering (at least 2 different queries). Answering {"no_data": true} without having searched is a failure, not an answer.
- Never blend flavours, sizes or variants. If several different products could match, return each as a separate candidate (max 3).
- If you cannot identify the product at all, return {"no_data": true, "candidates": []}. Do not invent a product.
- Values are per 100 g (or per 100 ml: set basis to "per100ml").
- If the pack has several components with separate nutrition tables (e.g. pancakes + syrup), use the main component's table only and say so in "note". Never add up columns of different tables.
- units: list ONLY the household measures that make sense for THIS product so a user can log it quickly, each with its weight in grams: for example a teaspoon (about 5 g of sugar/powder), a tablespoon (about 15 g), one unit/piece if the product is individually portioned, the serving size printed on the label, the whole package weight. Use Hebrew labels such as "כפית", "כף", "יחידה", "מנה", "חבילה שלמה". Omit measures that do not fit (no teaspoon for a bar of chocolate).
- Hebrew for name, brand, category, note, unit labels. Keep the product name as sold in Israel.`;

const JSON_SHAPE = `Answer with ONE JSON object and nothing else:
{
  "no_data": false,
  "candidates": [
    {
      "name": "",
      "brand": "",
      "size": "",
      "category": "",
      "confidence": "sourced" | "estimate",
      "basis": "per100g" | "per100ml",
      "per100": { "calories": 0, "protein": 0, "carbs": 0, "fat": 0 },
      "units": [ { "label": "", "grams": 0 } ],
      "barcode_on_page": true,
      "source_urls": [ "" ],
      "note": ""
    }
  ]
}`;

export function buildBarcodePrompt(code: string): string {
  return `You are a careful nutrition-data researcher for an Israeli food-tracking app.

Barcode (EAN/UPC/GTIN): ${code}
(Also search it without the leading zeros and with one leading zero; Israeli products start with 729.)

STEP 1 - Use Google Search to find which product has EXACTLY this barcode. Prefer manufacturer pages, Israeli retailer product pages (Shufersal, Victory, Rami Levy, Yochananof, Osher Ad...), Open Food Facts, and official food databases.
STEP 2 - Read the nutrition facts PER 100 g (or per 100 ml for drinks) of that exact product from a reliable page.

${SHARED_RULES}
- confidence "sourced": ONLY if you read the calories, protein, carbohydrates and fat of this exact product on a page you cite in source_urls, AND that page shows this barcode (set barcode_on_page=true). Do not round, average or infer.
- confidence "estimate": use this when you identified the product (or its exact type) but could NOT read exact values from a reliable source. Estimate from the product type and typical ingredients and say so in "note".

${JSON_SHAPE}`;
}

export interface AiKnownIdentity {
  name: string;
  brand?: string | null;
  sizeText?: string | null;
}

/** Barcode lookup where we already know the product NAME (kept by scrapers without nutrition values). */
export function buildBarcodeIdentityPrompt(code: string, identity: AiKnownIdentity): string {
  const clean = (v: string | null | undefined, max: number) => String(v ?? '').replace(/[\r\n"]+/g, ' ').trim().slice(0, max);
  const name = clean(identity.name, 160);
  const brand = clean(identity.brand, 80);
  const size = clean(identity.sizeText, 60);
  return `You are a careful nutrition-data researcher for an Israeli food-tracking app.

Barcode (EAN/UPC/GTIN): ${code}
Our database already knows this barcode belongs to: "${name}"${brand ? `, brand "${brand}"` : ''}${size ? `, package "${size}"` : ''}.
We do NOT have its nutrition values. The NAME is only a hint to help you search. The BARCODE is the authority: it is exactly what the user scanned, so the product you return MUST be the one that carries this barcode.

STEP 1 - Use Google Search (the barcode AND the name; also try the barcode without leading zeros) to find the page of this exact product, and VERIFY that the page shows this barcode. If a page matches the name but shows a different barcode (another flavour/size/variant), it is NOT this product: ignore it. If the barcode and the name conflict, trust the barcode. Prefer the manufacturer page, Israeli retailer product pages (Shufersal, Victory, Rami Levy, Yochananof, Osher Ad...), Open Food Facts.
STEP 2 - Read the nutrition facts PER 100 g (or per 100 ml for drinks) of that exact product (same flavour and size) from a reliable page.

${SHARED_RULES}
- confidence "sourced": ONLY if you read the calories, protein, carbohydrates and fat of this exact product (same flavour/variant) on a page you cite in source_urls. AND that page shows this barcode (set barcode_on_page=true). A page that matches only the name is not enough for "sourced". Do not round, average or infer.
- confidence "estimate": use this when you identified the product but could NOT read exact values from a reliable source. Estimate from the product type and typical ingredients and say so in "note".

${JSON_SHAPE}`;
}

export function buildTextPrompt(query: string): string {
  const q = String(query || '').replace(/[\r\n"]+/g, ' ').trim().slice(0, 80);
  return `You are a careful nutrition-data researcher for an Israeli food-tracking app.

The user searched our food catalog for: "${q}" (Hebrew or English). Our catalog had no good answer.

STEP 1 - Decide what the user most likely means: a specific packaged product sold in Israel, or a generic food/dish. If it is ambiguous (several flavours, brands or preparations), return up to 3 distinct candidates.
STEP 2 - Use Google Search to read the nutrition facts PER 100 g (or per 100 ml) from a reliable page: the manufacturer, an Israeli retailer product page, Open Food Facts, the Israeli Ministry of Health food database, or USDA for generic foods.

${SHARED_RULES}
- confidence "sourced": ONLY if you read the calories, protein, carbohydrates and fat for this food on a page you cite in source_urls. Do not round, average or infer. (barcode_on_page is not required for text searches; set it to false.)
- confidence "estimate": use this when you know what the food is but could NOT read exact values from a reliable source. Estimate from the food type and typical recipe/ingredients and say so in "note".
- For a text search you must ALWAYS return at least one candidate when the text names a food, dish or drink (an estimate is better than nothing). Return {"no_data": true} only if the text is not food at all.

${JSON_SHAPE}`;
}

// ---------------------------------------------------------------- parsing

/** Extracts the JSON object from a model answer (plain, fenced, or surrounded by prose). */
export function parseAiJson(text: string): Record<string, unknown> | null {
  const raw = String(text || '');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(body.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Google's grounding chunks usually carry an opaque redirect URI and the real site's domain as title,
 * so a cited page is accepted when its host matches a grounding chunk's title/host (either direction).
 */
export function urlMatchesGrounding(url: string, sources: GroundingSource[]): boolean {
  const host = hostOf(url);
  if (!host) return false;
  return sources.some((s) => {
    const titleHost = String(s.title || '').toLowerCase().replace(/^www\./, '').trim();
    const uriHost = hostOf(s.uri);
    const candidates = [titleHost, uriHost].filter(Boolean);
    return candidates.some((c) => host === c || host.endsWith(`.${c}`) || c.endsWith(`.${host}`));
  });
}

const UNIT_MIN_G = 0.5;
const UNIT_MAX_G = 3000;

export function normalizeAiUnits(rawUnits: unknown, basis: 'per100g' | 'per100ml'): FoodUnit[] {
  const suffix = basis === 'per100ml' ? 'מ״ל' : 'גרם';
  const out: FoodUnit[] = [];
  if (Array.isArray(rawUnits)) {
    for (const u of rawUnits) {
      if (!u || typeof u !== 'object') continue;
      const label = String((u as { label?: unknown }).label ?? '').trim().slice(0, 40);
      const grams = Math.round(Number((u as { grams?: unknown }).grams) * 10) / 10;
      if (!label || !Number.isFinite(grams) || grams < UNIT_MIN_G || grams > UNIT_MAX_G) continue;
      if (Math.round(grams) === 100 && /100/.test(label)) continue; // the 100 g unit is added below
      const display = /\d/.test(label) ? label : `${label} (${grams} ${suffix})`;
      if (out.some((x) => x.label === display || x.grams === grams)) continue;
      out.push({ label: display, grams });
      if (out.length >= 6) break;
    }
  }
  return mergeUniqueUnits(out, [{ label: `100 ${suffix}`, grams: 100 }]);
}

function num(v: unknown): number {
  const n = Number(typeof v === 'string' ? v.replace(',', '.') : v);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * kcal must roughly match 4P + 4C + 9F. The label is allowed to be much LOWER than that sum: fibre and polyols
 * (sorbitol, maltitol...) are counted inside "carbohydrates" but give 0-2.4 kcal/g (a real protein pancake label:
 * 316 kcal vs 466 by 4/4/9, 32 % lower). A label ABOVE the sum is not explained by anything, so that side stays tight.
 */
function isEnergyConsistent(m: MacroTargets): boolean {
  const expected = 4 * m.protein + 4 * m.carbs + 9 * m.fat;
  if (m.calories >= expected) return m.calories - expected <= Math.max(40, 0.3 * m.calories);
  return expected - m.calories <= Math.max(40, 0.45 * expected);
}

export function validateAiCandidatesDetailed(
  parsed: Record<string, unknown> | null,
  sources: GroundingSource[],
  mode: AiLookupMode = 'barcode'
): { candidates: AiCandidate[]; decisions: CandidateDecision[]; rawCount: number } {
  const decisions: CandidateDecision[] = [];
  if (!parsed || parsed.no_data === true) return { candidates: [], decisions, rawCount: 0 };
  const list: unknown[] = Array.isArray(parsed.candidates)
    ? (parsed.candidates as unknown[])
    : parsed.name && parsed.per100
    ? [parsed]
    : [];

  const out: AiCandidate[] = [];
  const seen = new Set<string>();
  list.slice(0, 6).forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      decisions.push({ index, name: '', action: 'dropped', reason: 'פריט לא תקין' });
      return;
    }
    const c = raw as Record<string, unknown>;
    const name = String(c.name ?? '').trim().slice(0, 120);
    const p = (c.per100 ?? {}) as Record<string, unknown>;
    const macros: MacroTargets = {
      calories: Math.round(num(p.calories)),
      protein: Math.round(num(p.protein) * 10) / 10,
      carbs: Math.round(num(p.carbs) * 10) / 10,
      fat: Math.round(num(p.fat) * 10) / 10,
    };
    const macroText = `${p.calories ?? '?'} קק״ל · ח׳ ${p.protein ?? '?'} · פ׳ ${p.carbs ?? '?'} · ש׳ ${p.fat ?? '?'}`;
    const drop = (reason: string) =>
      decisions.push({ index, name, action: 'dropped', reason, calories: macros.calories, macros: macroText });

    if (name.length < 2) return drop('שם חסר או קצר מדי');
    const nums = [macros.calories, macros.protein, macros.carbs, macros.fat];
    // Not numbers at all, negative, or everything zero: nothing an admin could review.
    if (!nums.every((n) => Number.isFinite(n) && n >= 0) || nums.every((n) => n === 0)) {
      return drop('ערכים תזונתיים חסרים, שליליים או אפס');
    }
    // Numbers that fail the plausibility checks are NOT thrown away: they are kept as `flagged` so the user sees
    // the product with an "invalid values" badge and an admin can approve, correct or block it.
    // Printed labels can exceed 100 g slightly (a real protein-pancake label sums to 110.7 g per 100 g); mixed
    // columns of different tables overshoot far more.
    let flagReason = '';
    if (!isValidMacroSet(macros)) {
      flagReason = 'ערך חורג מהטווח האפשרי ל-100 גרם (מעל 100 גרם של מרכיב או מעל 950 קק״ל)';
    } else if (macros.protein + macros.carbs + macros.fat > 115) {
      flagReason = 'סכום חלבון+פחמימה+שומן גבוה מ-115 ל-100 גרם';
    } else if (!isEnergyConsistent(macros)) {
      flagReason = `אי-התאמה אנרגטית: ${macros.calories} קק״ל מול ${Math.round(4 * macros.protein + 4 * macros.carbs + 9 * macros.fat)} לפי 4/4/9`;
    }

    const claimedUrls = (Array.isArray(c.source_urls) ? (c.source_urls as unknown[]) : [])
      .map((u) => String(u ?? '').trim())
      .filter((u) => /^https?:\/\//i.test(u))
      .slice(0, 5);
    const groundedUrls = claimedUrls.filter((u) => urlMatchesGrounding(u, sources));
    let confidence: AiConfidence = c.confidence === 'sourced' && !flagReason ? 'sourced' : 'estimate';
    const claimedSourced = c.confidence === 'sourced';
    let note = String(c.note ?? '').trim().slice(0, 200);
    let downgradeReason = '';
    if (confidence === 'sourced') {
      if (groundedUrls.length === 0) downgradeReason = 'הועבר להשערה: אף עמוד שצוטט לא אומת מול תוצאות החיפוש';
      else if (mode === 'barcode' && c.barcode_on_page !== true) downgradeReason = 'הועבר להשערה: המודל לא אישר שהברקוד מופיע בעמוד';
      if (downgradeReason) {
        confidence = 'estimate';
        note = `${note ? note + ' · ' : ''}${mode === 'barcode' ? 'לא אומת מקור לברקוד' : 'לא אומת מקור'}`;
      }
    }

    const key = `${name.toLowerCase()}:${macros.calories}`;
    if (seen.has(key)) return drop('כפילות (אותו שם ואותן קלוריות)');
    seen.add(key);

    const basis = c.basis === 'per100ml' ? 'per100ml' : 'per100g';
    out.push({
      ...(flagReason ? { review: { status: 'flagged' as const, reason: flagReason } } : {}),
      name,
      brand: String(c.brand ?? '').trim().slice(0, 60),
      category: String(c.category ?? '').trim().slice(0, 40),
      per100g: macros,
      units: normalizeAiUnits(c.units, basis),
      confidence,
      sourceUrls: confidence === 'sourced' ? groundedUrls : claimedUrls.slice(0, 3),
      note,
    });
    decisions.push({
      index,
      name,
      action: flagReason ? 'flagged' : claimedSourced && confidence === 'estimate' ? 'downgraded' : 'kept',
      confidence,
      reason: flagReason
        ? `נשמר לבדיקת מנהל (לא מוצג כאמין): ${flagReason}`
        : downgradeReason || (confidence === 'sourced' ? 'מקור אומת' : 'השערה לפי המודל'),
      calories: macros.calories,
      macros: macroText,
      citedUrls: claimedUrls,
      groundedUrls,
    });
  });
  // Plausible products first (sourced before estimates), flagged ones last; at most 3.
  const rank = (x: AiCandidate) => (x.review ? 2 : x.confidence === 'sourced' ? 0 : 1);
  return {
    candidates: out.sort((a, b) => rank(a) - rank(b)).slice(0, 3),
    decisions,
    rawCount: list.length,
  };
}

export function validateAiCandidates(
  parsed: Record<string, unknown> | null,
  sources: GroundingSource[],
  mode: AiLookupMode = 'barcode'
): AiCandidate[] {
  return validateAiCandidatesDetailed(parsed, sources, mode).candidates;
}

// ---------------------------------------------------------------- model call

/** Models tried in order for a grounded call (names live in geminiClient.ts as well). */
export const BARCODE_AI_MODELS = ['gemini-3.6-flash', 'gemini-3.8-flash'] as const;

/**
 * Models in the order they are tried. Production traces (2026-12-01): gemini-2.5-flash answers HTTP 404
 * (no longer served) so it is not in the list; with default thinking gemini-3.x timed out (>28 s). Override without a deploy
 * with BARCODE_AI_MODELS="model-a,model-b" (comma separated, tried in that order).
 */
export function getBarcodeAiModels(): string[] {
  const fromEnv = String(process.env.BARCODE_AI_MODELS || '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => /^[a-z0-9][a-z0-9.\-]{2,60}$/i.test(m));
  return fromEnv.length > 0 ? fromEnv : [...BARCODE_AI_MODELS];
}

/**
 * The url_context tool lets the model read the pages it found, and reports which pages it really retrieved.
 * That report is our evidence for a cited source: gemini-3.x flash searches during its thinking phase and then
 * returns NO groundingMetadata, so grounding chunks alone cannot verify anything on those models.
 * OFF by default (opt-in with BARCODE_AI_URL_CONTEXT=1): the first production runs with it on timed out twice
 * (>24 s per model) where the same lookup without it answered in ~19 s.
 */
export function isUrlContextEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test(String(process.env.BARCODE_AI_URL_CONTEXT || '').trim());
}

/**
 * Moderate "thinking": default (high) thinking timed out, but `low` made gemini-3.6-flash answer in 23 tokens
 * WITHOUT running any web search ({"no_data": true}). `medium` keeps it deciding to search without the long wait.
 */
function thinkingConfigFor(model: string, degraded = false): Record<string, unknown> | undefined {
  if (/^gemini-2\.5/.test(model)) return { thinkingBudget: degraded ? 512 : 2048 };
  // After a failed first attempt the retry trades depth for speed: it must fit in the remaining budget.
  if (/^gemini-3/.test(model)) return { thinkingLevel: degraded ? 'low' : 'medium' };
  return undefined;
}

// Everything must fit inside the route's 60 s limit (maxDuration) and the client's 55 s timeout.
// Measured: a search-grounded call with medium thinking takes 19 s and sometimes more than 24 s (two 24 s timeouts
// in a row on 2026-12-02), so the first attempt gets most of the budget; the fallback is a quicker, lower-thinking try.
const FIRST_ATTEMPT_TIMEOUT_MS = 34_000;
const FALLBACK_TIMEOUT_MS = 24_000;
const TOTAL_BUDGET_MS = 50_000;

/**
 * Direct REST call so the Google Search tool and its grounding metadata are available (the installed
 * SDK only types the legacy retrieval tool). The key travels in a header, never in the URL.
 * JSON mime type is deliberately NOT requested: not every model allows it together with search.
 */
export async function callGeminiGrounded(
  apiKey: string,
  prompt: string,
  usageModule = 'ai_lookup'
): Promise<GroundedAnswer | { error: string; attempts?: GroundedAttempt[] }> {
  const startedAt = Date.now();
  const errors: string[] = [];
  const attempts: GroundedAttempt[] = [];
  const models = getBarcodeAiModels();
  let useUrlContext = isUrlContextEnabled();
  for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
    const model = models[modelIndex];
    const sentWithUrlContext = useUrlContext;
    let urlsRetrieved: string[] = [];
    const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
    if (remaining < 6_000) break;
    const controller = new AbortController();
    // An HTTP 400 retry (url_context rejected) is not a degraded attempt; any other earlier failure is.
    const degraded = attempts.some((a) => a.errorKind !== 'http_400');
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(degraded ? FALLBACK_TIMEOUT_MS : FIRST_ATTEMPT_TIMEOUT_MS, remaining)
    );
    const attemptStartedAt = Date.now();
    const record = (
      ok: boolean,
      info: {
        errorKind?: string;
        httpStatus?: number;
        usage?: GeminiUsageMeta;
        queries?: string[];
        sources?: GroundingSource[];
        finishReason?: string;
      } = {}
    ) => {
      const durationMs = Date.now() - attemptStartedAt;
      const queries = info.queries ?? [];
      attempts.push({
        model,
        ok,
        httpStatus: info.httpStatus,
        durationMs,
        errorKind: info.errorKind,
        usage: info.usage,
        searchQueries: queries,
        urlsRetrieved,
        urlContext: sentWithUrlContext,
        finishReason: info.finishReason,
      });
      recordAiUsage({
        module: usageModule,
        kind: 'grounded',
        model,
        ok,
        errorKind: info.errorKind,
        durationMs,
        inputTokens: info.usage?.promptTokenCount,
        outputTokens: info.usage?.candidatesTokenCount,
        thinkingTokens: info.usage?.thoughtsTokenCount,
        toolTokens: info.usage?.toolUsePromptTokenCount,
        cachedTokens: info.usage?.cachedContentTokenCount,
        searchQueries: queries.length,
        detail: {
          httpStatus: info.httpStatus,
          promptChars: prompt.length,
          finishReason: info.finishReason,
          webSearchQueries: queries.slice(0, 8).map((q) => q.slice(0, 100)),
          sourceDomains: (info.sources ?? []).map((src) => src.title || src.uri).slice(0, 10),
          urlContext: sentWithUrlContext,
          urlsRetrieved: urlsRetrieved.map((u) => u.slice(0, 160)).slice(0, 6),
          attemptIndex: attempts.length,
        },
      });
    };
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          tools: sentWithUrlContext ? [{ google_search: {} }, { url_context: {} }] : [{ google_search: {} }],
          generationConfig: {
            temperature: 0.1,
            ...(thinkingConfigFor(model, degraded) ? { thinkingConfig: thinkingConfigFor(model, degraded) } : {}),
          },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        record(false, { errorKind: `http_${res.status}`, httpStatus: res.status });
        errors.push(`${model}:${res.status}`);
        if (res.status === 400 && sentWithUrlContext) {
          // This model may not accept url_context together with search: retry it (and the rest) without it.
          useUrlContext = false;
          modelIndex--;
          continue;
        }
        if (res.status === 401 || res.status === 403) break; // key problem: other models will fail the same way
        continue;
      }
      const data = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
          finishReason?: string;
          urlContextMetadata?: {
            urlMetadata?: Array<{ retrievedUrl?: string; urlRetrievalStatus?: string }>;
            url_metadata?: Array<{ retrieved_url?: string; url_retrieval_status?: string }>;
          };
          groundingMetadata?: {
            groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
            webSearchQueries?: string[];
          };
        }>;
        usageMetadata?: GeminiUsageMeta;
      };
      const cand = data.candidates?.[0];
      const text = (cand?.content?.parts ?? []).map((p) => p.text ?? '').join('');
      const queries = (cand?.groundingMetadata?.webSearchQueries ?? []).map((q) => String(q));
      const sources: GroundingSource[] = (cand?.groundingMetadata?.groundingChunks ?? [])
        .map((ch) => ({ uri: ch.web?.uri ?? '', title: ch.web?.title ?? '' }))
        .filter((src) => src.uri || src.title);
      // Pages the url_context tool really retrieved count as sources (verifiable even when grounding chunks are missing).
      const urlMeta = cand?.urlContextMetadata?.urlMetadata ?? [];
      const urlMetaSnake = cand?.urlContextMetadata?.url_metadata ?? [];
      urlsRetrieved = [
        ...urlMeta.filter((u) => /SUCCESS/i.test(String(u.urlRetrievalStatus || ''))).map((u) => String(u.retrievedUrl || '')),
        ...urlMetaSnake.filter((u) => /SUCCESS/i.test(String(u.url_retrieval_status || ''))).map((u) => String(u.retrieved_url || '')),
      ].filter((u) => /^https?:\/\//i.test(u));
      for (const u of urlsRetrieved) {
        const host = hostOf(u);
        if (host && !sources.some((src) => src.uri === u)) sources.push({ uri: u, title: host });
      }
      const finishReason = cand?.finishReason ? String(cand.finishReason) : undefined;
      if (!text.trim()) {
        // The call (and its searches) may still have been billed.
        record(false, { errorKind: 'empty', httpStatus: res.status, usage: data.usageMetadata, queries, sources, finishReason });
        errors.push(`${model}:empty`);
        continue;
      }
      // "No data" without a single web search means the model skipped the tool, not that the product is unknown.
      // Treat it as a failed attempt (next model, short retry window) instead of caching "no data" for 14 days.
      if (queries.length === 0 && sources.length === 0 && /"no_data"\s*:\s*true/i.test(text)) {
        record(false, { errorKind: 'no_search', httpStatus: res.status, usage: data.usageMetadata, queries, sources, finishReason });
        errors.push(`${model}:no_search`);
        continue;
      }
      record(true, { httpStatus: res.status, usage: data.usageMetadata, queries, sources, finishReason });
      return { text, sources, model, attempts, searchQueries: queries, usage: data.usageMetadata, finishReason };
    } catch (err) {
      record(false, { errorKind: controller.signal.aborted ? 'timeout' : 'network' });
      errors.push(`${model}:${controller.signal.aborted ? 'timeout' : err instanceof Error ? err.message.slice(0, 80) : 'error'}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return { error: errors.join(' | ') || 'no model available', attempts };
}

// ---------------------------------------------------------------- orchestration

let testModel: GroundedModelCall | null = null;
/** Test hook: replaces the web-grounded model call. */
export function setBarcodeAiModelForTests(fn: GroundedModelCall | null): void {
  testModel = fn;
}

export function isBarcodeAiDisabled(): boolean {
  return /^(1|true|yes)$/i.test(String(process.env.BARCODE_AI_DISABLED || '').trim());
}

export function hasBarcodeAiKey(): boolean {
  return Boolean(cleanGeminiKey(process.env.GEMINI_API_KEY));
}

const ANSWER_TEXT_CAP = 12_000;

async function resolveWithAi(
  prompt: string,
  mode: AiLookupMode,
  /** Mode used for validating candidates; defaults to `mode`. */
  validateMode: AiLookupMode = mode
): Promise<AiResolveResult> {
  const startedAt = Date.now();
  const baseDetails = (extra: Partial<AiResolveDetails> = {}): AiResolveDetails => ({
    mode,
    prompt,
    sources: [],
    searchQueries: [],
    attempts: [],
    parsedOk: false,
    rawCandidateCount: 0,
    decisions: [],
    durationMs: Date.now() - startedAt,
    ...extra,
  });

  if (isBarcodeAiDisabled()) {
    return { outcome: 'disabled', candidates: [], reason: 'BARCODE_AI_DISABLED', details: baseDetails() };
  }
  const call: GroundedModelCall | null =
    testModel ??
    (hasBarcodeAiKey()
      ? (p) => callGeminiGrounded(cleanGeminiKey(process.env.GEMINI_API_KEY), p, mode === 'barcode' ? 'ai_lookup_barcode' : 'ai_lookup_text')
      : null);
  if (!call) return { outcome: 'disabled', candidates: [], reason: 'no GEMINI_API_KEY', details: baseDetails() };

  const answer = await call(prompt);
  if ('error' in answer) {
    return {
      outcome: 'error',
      candidates: [],
      reason: answer.error,
      details: baseDetails({ attempts: answer.attempts ?? [] }),
    };
  }

  const truncated = answer.text.length > ANSWER_TEXT_CAP;
  const answerDetails = {
    answerText: truncated ? answer.text.slice(0, ANSWER_TEXT_CAP) : answer.text,
    answerTruncated: truncated,
    sources: answer.sources,
    searchQueries: answer.searchQueries ?? [],
    attempts: answer.attempts ?? [],
    usage: answer.usage,
    finishReason: answer.finishReason,
  };

  const parsed = parseAiJson(answer.text);
  if (!parsed) {
    return {
      outcome: 'error',
      candidates: [],
      model: answer.model,
      reason: 'unparseable answer',
      details: baseDetails({ ...answerDetails, parsedOk: false }),
    };
  }

  const v = validateAiCandidatesDetailed(parsed, answer.sources, validateMode);
  return {
    outcome: v.candidates.length > 0 ? 'found' : 'no_data',
    candidates: v.candidates,
    model: answer.model,
    details: baseDetails({
      ...answerDetails,
      parsedJson: parsed,
      parsedOk: true,
      modelNoData: parsed.no_data === true,
      rawCandidateCount: v.rawCount,
      decisions: v.decisions,
    }),
  };
}

/**
 * When every candidate was dropped (e.g. impossible macros) the model may still have identified the product.
 * Returns that identity (name/brand/size) only when the model said the barcode is on a cited page: it is kept
 * as a name-only hint (never as nutrition data).
 */
export function identityHintFromResult(
  result: AiResolveResult
): { name: string; brand?: string; sizeText?: string; sourceUrl?: string } | null {
  const parsed = result.details?.parsedJson as { candidates?: unknown } | undefined;
  const list = Array.isArray(parsed?.candidates) ? (parsed!.candidates as unknown[]) : [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const name = String(c.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const urls = (Array.isArray(c.source_urls) ? (c.source_urls as unknown[]) : [])
      .map((u) => String(u ?? '').trim())
      .filter((u) => /^https?:\/\//i.test(u));
    if (name.length < 3 || c.barcode_on_page !== true || urls.length === 0) continue;
    const brand = String(c.brand ?? '').trim().slice(0, 80);
    const size = String(c.size ?? '').trim().slice(0, 40);
    return { name, ...(brand ? { brand } : {}), ...(size ? { sizeText: size } : {}), sourceUrl: urls[0] };
  }
  return null;
}

export function resolveBarcodeWithAi(code: string, identity?: AiKnownIdentity | null): Promise<AiResolveResult> {
  // The barcode stays the signature even when we know the name: "sourced" still requires the barcode on the cited page.
  return identity
    ? resolveWithAi(buildBarcodeIdentityPrompt(code, identity), 'barcode')
    : resolveWithAi(buildBarcodePrompt(code), 'barcode');
}

export function resolveTextWithAi(query: string): Promise<AiResolveResult> {
  return resolveWithAi(buildTextPrompt(query), 'text');
}
