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
}

export interface GroundingSource {
  uri: string;
  title: string;
}

export interface GroundedAnswer {
  text: string;
  sources: GroundingSource[];
  model?: string;
}

export type GroundedModelCall = (prompt: string) => Promise<GroundedAnswer | { error: string }>;

export type AiResolveOutcome = 'found' | 'no_data' | 'error' | 'disabled';

export interface AiResolveResult {
  outcome: AiResolveOutcome;
  candidates: AiCandidate[];
  model?: string;
  reason?: string;
}

// ---------------------------------------------------------------- prompt

const SHARED_RULES = `STRICT RULES
- Never blend flavours, sizes or variants. If several different products could match, return each as a separate candidate (max 3).
- If you cannot identify the product at all, return {"no_data": true, "candidates": []}. Do not invent a product.
- Values are per 100 g (or per 100 ml: set basis to "per100ml").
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

export function buildTextPrompt(query: string): string {
  const q = String(query || '').replace(/[\r\n"]+/g, ' ').trim().slice(0, 80);
  return `You are a careful nutrition-data researcher for an Israeli food-tracking app.

The user searched our food catalog for: "${q}" (Hebrew or English). Our catalog had no good answer.

STEP 1 - Decide what the user most likely means: a specific packaged product sold in Israel, or a generic food/dish. If it is ambiguous (several flavours, brands or preparations), return up to 3 distinct candidates.
STEP 2 - Use Google Search to read the nutrition facts PER 100 g (or per 100 ml) from a reliable page: the manufacturer, an Israeli retailer product page, Open Food Facts, the Israeli Ministry of Health food database, or USDA for generic foods.

${SHARED_RULES}
- confidence "sourced": ONLY if you read the calories, protein, carbohydrates and fat for this food on a page you cite in source_urls. Do not round, average or infer. (barcode_on_page is not required for text searches; set it to false.)
- confidence "estimate": use this when you know what the food is but could NOT read exact values from a reliable source. Estimate from the food type and typical recipe/ingredients and say so in "note".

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

/** kcal must roughly match 4P + 4C + 9F (fibre, polyols and alcohol explain small gaps). */
function isEnergyConsistent(m: MacroTargets): boolean {
  const expected = 4 * m.protein + 4 * m.carbs + 9 * m.fat;
  const tolerance = Math.max(40, 0.3 * Math.max(m.calories, expected));
  return Math.abs(m.calories - expected) <= tolerance;
}

export function validateAiCandidates(
  parsed: Record<string, unknown> | null,
  sources: GroundingSource[],
  mode: AiLookupMode = 'barcode'
): AiCandidate[] {
  if (!parsed || parsed.no_data === true) return [];
  const list: unknown[] = Array.isArray(parsed.candidates)
    ? (parsed.candidates as unknown[])
    : parsed.name && parsed.per100
    ? [parsed]
    : [];

  const out: AiCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of list.slice(0, 6)) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const name = String(c.name ?? '').trim().slice(0, 120);
    if (name.length < 2) continue;
    const p = (c.per100 ?? {}) as Record<string, unknown>;
    const macros: MacroTargets = {
      calories: Math.round(num(p.calories)),
      protein: Math.round(num(p.protein) * 10) / 10,
      carbs: Math.round(num(p.carbs) * 10) / 10,
      fat: Math.round(num(p.fat) * 10) / 10,
    };
    if (!isValidMacroSet(macros)) continue;
    if (macros.protein + macros.carbs + macros.fat > 105) continue;
    if (!isEnergyConsistent(macros)) continue;

    const claimedUrls = (Array.isArray(c.source_urls) ? (c.source_urls as unknown[]) : [])
      .map((u) => String(u ?? '').trim())
      .filter((u) => /^https?:\/\//i.test(u))
      .slice(0, 5);
    const groundedUrls = claimedUrls.filter((u) => urlMatchesGrounding(u, sources));
    let confidence: AiConfidence = c.confidence === 'sourced' ? 'sourced' : 'estimate';
    let note = String(c.note ?? '').trim().slice(0, 200);
    if (confidence === 'sourced' && (groundedUrls.length === 0 || (mode === 'barcode' && c.barcode_on_page !== true))) {
      confidence = 'estimate';
      note = `${note ? note + ' · ' : ''}${mode === 'barcode' ? 'לא אומת מקור לברקוד' : 'לא אומת מקור'}`;
    }

    const key = `${name.toLowerCase()}:${macros.calories}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const basis = c.basis === 'per100ml' ? 'per100ml' : 'per100g';
    out.push({
      name,
      brand: String(c.brand ?? '').trim().slice(0, 60),
      category: String(c.category ?? '').trim().slice(0, 40),
      per100g: macros,
      units: normalizeAiUnits(c.units, basis),
      confidence,
      sourceUrls: confidence === 'sourced' ? groundedUrls : claimedUrls.slice(0, 3),
      note,
    });
  }
  // Sourced first, then estimates; at most 3.
  return out.sort((a, b) => Number(b.confidence === 'sourced') - Number(a.confidence === 'sourced')).slice(0, 3);
}

// ---------------------------------------------------------------- model call

/** Models tried in order for a grounded call (names live in geminiClient.ts as well). */
export const BARCODE_AI_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-2.5-flash'] as const;

const PER_MODEL_TIMEOUT_MS = 28_000;
const TOTAL_BUDGET_MS = 45_000;

/**
 * Direct REST call so the Google Search tool and its grounding metadata are available (the installed
 * SDK only types the legacy retrieval tool). The key travels in a header, never in the URL.
 * JSON mime type is deliberately NOT requested: not every model allows it together with search.
 */
export async function callGeminiGrounded(apiKey: string, prompt: string): Promise<GroundedAnswer | { error: string }> {
  const startedAt = Date.now();
  const errors: string[] = [];
  for (const model of BARCODE_AI_MODELS) {
    const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
    if (remaining < 6_000) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(PER_MODEL_TIMEOUT_MS, remaining));
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.1 },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        errors.push(`${model}:${res.status}`);
        if (res.status === 401 || res.status === 403) break; // key problem: other models will fail the same way
        continue;
      }
      const data = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
          groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> };
        }>;
      };
      const cand = data.candidates?.[0];
      const text = (cand?.content?.parts ?? []).map((p) => p.text ?? '').join('');
      if (!text.trim()) {
        errors.push(`${model}:empty`);
        continue;
      }
      const sources: GroundingSource[] = (cand?.groundingMetadata?.groundingChunks ?? [])
        .map((ch) => ({ uri: ch.web?.uri ?? '', title: ch.web?.title ?? '' }))
        .filter((s) => s.uri || s.title);
      return { text, sources, model };
    } catch (err) {
      errors.push(`${model}:${controller.signal.aborted ? 'timeout' : err instanceof Error ? err.message.slice(0, 80) : 'error'}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return { error: errors.join(' | ') || 'no model available' };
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

async function resolveWithAi(prompt: string, mode: AiLookupMode): Promise<AiResolveResult> {
  if (isBarcodeAiDisabled()) return { outcome: 'disabled', candidates: [], reason: 'BARCODE_AI_DISABLED' };
  const call: GroundedModelCall | null =
    testModel ??
    (hasBarcodeAiKey()
      ? (p) => callGeminiGrounded(cleanGeminiKey(process.env.GEMINI_API_KEY), p)
      : null);
  if (!call) return { outcome: 'disabled', candidates: [], reason: 'no GEMINI_API_KEY' };

  const answer = await call(prompt);
  if ('error' in answer) return { outcome: 'error', candidates: [], reason: answer.error };

  const parsed = parseAiJson(answer.text);
  if (!parsed) return { outcome: 'error', candidates: [], model: answer.model, reason: 'unparseable answer' };

  const candidates = validateAiCandidates(parsed, answer.sources, mode);
  return {
    outcome: candidates.length > 0 ? 'found' : 'no_data',
    candidates,
    model: answer.model,
  };
}

export function resolveBarcodeWithAi(code: string): Promise<AiResolveResult> {
  return resolveWithAi(buildBarcodePrompt(code), 'barcode');
}

export function resolveTextWithAi(query: string): Promise<AiResolveResult> {
  return resolveWithAi(buildTextPrompt(query), 'text');
}
