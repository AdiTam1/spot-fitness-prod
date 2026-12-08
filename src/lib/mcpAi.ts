/**
 * AI meal analysis for agents (MCP). The analysis itself is the app's own `/api/ai/analyze-meal` handler, called
 * in-process with a short-lived session minted for the token's trainee, so every rule of the app applies unchanged:
 * live account check, per-minute/hour/day AI quotas (the same ones the user's phone draws from), image validation,
 * catalog grounding, and sanity clamps.
 *
 * Analysis only PROPOSES: nothing is written to the diary. The proposal comes back as a signed, expiring
 * `analysis_id` (stateless, tamper-proof, bound to the trainee) that `commit_ai_analysis` turns into diary items, so
 * the agent can show the user the result first and cannot invent macro values on the way.
 */
import { plausibilityWarning } from '@/lib/nutritionPlausibility';
import crypto from 'node:crypto';
import type { LoggedFoodItem, MacroTargets, LoggedMealEntry, DailyLog, TraineeProfile } from '@/types/nutrition';
import { signScopedBlob, verifyScopedBlob } from '@/lib/serverAuth';
import { callAppRoute } from '@/lib/mcpInternalCall';
import { israelDateKey } from '@/lib/mcpWater';
import type { AgentCallContext } from '@/lib/mcpGuard';
import { appendMealHistoryEntry } from '@/lib/mealHistory';
import { clampLoggedItems, MAX_ITEMS_PER_MEAL } from '@/lib/loggedItemClamp';
import { MAX_ITEM_GRAMS } from '@/lib/itemLimits';
import { resolveTraineeMealSlotForEditing } from '@/lib/mealSlots';
import {
  agentWrite, dayTotalsAll, dayWindow, emptyDay, fail, fingerprint, isValidDateKey, loadForRead, NO_DAYS, projectItem, r1, safeText, totalsOf,
  type DiaryResult,
} from '@/lib/mcpDiary';
import { imageViewUrl, loadStoredImage, ownImagePath } from '@/lib/mcpMedia';
import { searchFoodForAgent } from '@/lib/mcpDiary';
import { consumeRoleRateLimit, refundRoleRateLimit } from '@/lib/roleRateLimit';
import { cleanGeminiKey, callGeminiJson, GEMINI_VISION_MODELS } from '@/lib/geminiClient';
import { normalizeBarcodeInput } from '@/lib/barcode';

const MAX_IMAGES = 4;
const MAX_TEXT = 600;
const PROPOSAL_TTL_S = 30 * 60;
const PROPOSAL_SCOPE = 'mcp-ai-proposal';

interface CompactItem {
  n: string; g: number; m: MacroTargets; p?: MacroTargets; c?: string; ph?: boolean; q?: number; u?: string;
  k?: CompactItem[];
}
interface Proposal { tid: string; photo: boolean; items: CompactItem[]; at: number }

function macros(m: Partial<MacroTargets> | undefined): MacroTargets {
  return {
    calories: Math.max(0, Math.round(Number(m?.calories) || 0)),
    protein: r1(Math.max(0, Number(m?.protein) || 0)),
    carbs: r1(Math.max(0, Number(m?.carbs) || 0)),
    fat: r1(Math.max(0, Number(m?.fat) || 0)),
  };
}

function compact(it: LoggedFoodItem, depth = 0): CompactItem {
  return {
    n: safeText(it.name, 80) || 'פריט',
    g: Math.max(1, Math.min(MAX_ITEM_GRAMS, Math.round(Number(it.grams) || 0))),
    m: macros(it.macros),
    ...(it.per100g ? { p: macros(it.per100g) } : {}),
    ...(it.matchedCatalogId ? { c: String(it.matchedCatalogId).slice(0, 80) } : {}),
    ...(depth < 2 && it.components?.length ? { k: it.components.slice(0, 12).map((c) => compact(c, depth + 1)) } : {}),
  };
}

function expand(c: CompactItem, photo: boolean, seed: string, depth = 0): LoggedFoodItem {
  const id = `mcp-${crypto.createHash('sha256').update(`${seed}|${depth}|${c.n}|${c.g}|${c.m.calories}`).digest('hex').slice(0, 12)}`;
  return {
    id,
    name: c.n,
    unitLabel: 'גרם',
    quantity: c.g,
    grams: c.g,
    macros: c.m,
    ...(c.p ? { per100g: c.p } : {}),
    source: photo ? 'ai-photo' : 'ai-text',
    ...(c.c ? { matchedCatalogId: c.c } : {}),
    inputConfidence: photo ? 'visual-estimate' : 'reported',
    ...(depth < 2 && c.k?.length ? { components: c.k.map((x) => expand(x, photo, `${seed}|${id}`, depth + 1)) } : {}),
  };
}

function view(c: CompactItem, i: number) {
  return {
    index: i,
    name: c.n,
    grams: c.g,
    calories: c.m.calories,
    protein: c.m.protein,
    carbs: c.m.carbs,
    fat: c.m.fat,
    ...(c.k?.length ? { components: c.k.map((x) => ({ name: x.n, grams: x.g, calories: x.m.calories })) } : {}),
    ...itemValueWarning(c),
  };
}

/** AI estimates can still be off: flag an item whose per-100 g values are implausible so the agent warns the user. */
function itemValueWarning(c: CompactItem): { value_warning?: string } {
  const per100 =
    c.p ??
    (c.g >= 5
      ? { calories: (c.m.calories * 100) / c.g, protein: (c.m.protein * 100) / c.g, carbs: (c.m.carbs * 100) / c.g, fat: (c.m.fat * 100) / c.g }
      : null);
  const w = per100 ? plausibilityWarning(per100) : undefined;
  return w ? { value_warning: w } : {};
}


export interface AnalyzeInput { text?: string; image_ids?: string[] }

export async function analyzeMealForAgent(
  traineeId: string,
  input: AnalyzeInput,
  ctx: AgentCallContext,
  now: Date = new Date()
): Promise<DiaryResult<Record<string, unknown>>> {
  const loaded = await loadForRead(traineeId, ctx, now, 'ai:use', NO_DAYS);
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  const text = typeof input.text === 'string' ? input.text.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩<>]/g, ' ').trim() : '';
  if (text.length > MAX_TEXT) return fail('INVALID_INPUT', `text is limited to ${MAX_TEXT} characters`);
  const rawIds = Array.isArray(input.image_ids) ? input.image_ids : [];
  if (rawIds.length > MAX_IMAGES) return fail('INVALID_INPUT', `At most ${MAX_IMAGES} images per analysis`);
  const urls: string[] = [];
  for (const id of rawIds) {
    const p = ownImagePath(traineeId, id);
    if (!p) return fail('INVALID_INPUT', 'image_ids must be ids returned by upload_image');
    urls.push(imageViewUrl(p));
  }
  if (!text && urls.length === 0) return fail('INVALID_INPUT', 'Give text, image_ids, or both');

  const res = await callAppRoute(t, '/api/ai/analyze-meal', () => import('@/app/api/ai/analyze-meal/route'), {
    mode: 'analyze', ...(text ? { textPrompt: text } : {}), ...(urls.length ? { imageDataUrls: urls } : {}),
  });
  const json = res.json;
  if (res.status === 429) return fail('UNAVAILABLE', safeText(json.error, 200) || 'AI quota reached for now. Try again later or add the foods with search_food.');
  if (res.status >= 400) {
    const msg = safeText(json.error, 240) || 'The analysis failed';
    return fail(res.status < 500 ? 'INVALID_INPUT' : 'UNAVAILABLE', msg);
  }
  const items = (Array.isArray(json.items) ? (json.items as LoggedFoodItem[]) : []).slice(0, MAX_ITEMS_PER_MEAL).map((x) => compact(x));
  const questions = Array.isArray(json.clarificationQuestions)
    ? (json.clarificationQuestions as Array<{ id?: string; question?: string; text?: string; options?: unknown[] }>).slice(0, 5).map((q) => ({
        question: safeText(q.question ?? q.text, 200),
        ...(Array.isArray(q.options) ? { options: q.options.slice(0, 6).map((o) => safeText(typeof o === 'string' ? o : (o as { label?: string })?.label, 60)) } : {}),
      }))
    : [];
  const photo = urls.length > 0;
  const analysisId = items.length
    ? signScopedBlob(PROPOSAL_SCOPE, { tid: t.id, photo, items, at: now.getTime() } satisfies Proposal, PROPOSAL_TTL_S)
    : undefined;
  return {
    ok: true,
    engine: safeText(json.engine, 40),
    is_fallback: Boolean(json.isAiFallback),
    summary: safeText(json.summary, 400),
    items: items.map(view),
    totals: totalsOf(items.map((c) => ({ macros: c.m }) as LoggedFoodItem)),
    ...(analysisId ? { analysis_id: analysisId, expires_in_minutes: PROPOSAL_TTL_S / 60 } : {}),
    ...(questions.length ? { clarification_questions: questions } : {}),
    note: 'Nothing was saved. Show the user the items and totals; after they agree call commit_ai_analysis. If clarification_questions exist, ask the user and call analyze_meal again with the answers added to the text.',
  };
}

export interface CommitInput {
  analysis_id: string;
  meal_slot_id: string;
  idempotency_key: string;
  date?: string;
  item_indexes?: number[];
  meal_time?: string;
}

export async function commitAiAnalysisForAgent(traineeId: string, input: CommitInput, ctx: AgentCallContext, now: Date = new Date()) {
  const proposal = verifyScopedBlob<Proposal>(PROPOSAL_SCOPE, input.analysis_id);
  if (!proposal || proposal.tid !== traineeId || !Array.isArray(proposal.items)) {
    return fail('INVALID_INPUT', 'analysis_id is invalid or expired. Run analyze_meal again.');
  }
  const slotId = safeText(input.meal_slot_id, 60);
  if (!slotId) return fail('INVALID_INPUT', 'meal_slot_id is required (see get_day.slots)');
  if (input.meal_time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.meal_time)) return fail('INVALID_INPUT', 'meal_time must be HH:MM');
  const idx = Array.isArray(input.item_indexes) && input.item_indexes.length
    ? [...new Set(input.item_indexes)].filter((i) => Number.isInteger(i) && i >= 0 && i < proposal.items.length)
    : proposal.items.map((_, i) => i);
  if (!idx.length) return fail('INVALID_INPUT', 'item_indexes match no item of this analysis');
  const date = input.date ?? israelDateKey(now);
  const chosen = idx.map((i) => proposal.items[i]);
  const action = `mcp.commit_ai_analysis:${fingerprint([date, slotId, chosen, input.meal_time ?? ''])}`;

  return agentWrite<{ date: string; meal_slot_id: string; added: ReturnType<typeof projectItem>[]; slot_totals: MacroTargets; day_consumed: MacroTargets; replayed: boolean }>(
    traineeId, ctx, now,
    {
      key: input.idempotency_key,
      action,
      date,
      replay: (t) => ({
        ok: true, date, meal_slot_id: slotId, added: [],
        slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []),
        day_consumed: dayTotalsAll(t.logs?.[date]),
        replayed: true,
      }),
      apply: (t: TraineeProfile) => {
        const day = t.logs?.[date] ?? emptyDay(t, date);
        const existing = day.meals?.[slotId];
        const { isOrphan } = resolveTraineeMealSlotForEditing(t, slotId, { date, dayType: day.dayType });
        if (isOrphan && !existing) return fail('UNKNOWN_SLOT', 'meal_slot_id is not a slot of this trainee today (see get_day.slots)');
        const prev = existing?.items || [];
        if (prev.length + chosen.length > MAX_ITEMS_PER_MEAL) return fail('MEAL_FULL', 'This meal does not have room for these items');
        const seed = `${proposal.at}|${t.id}`;
        if (chosen.some((c) => prev.some((p) => p.id === expand(c, proposal.photo, seed).id))) return fail('IDEMPOTENCY_CONFLICT', 'This analysis was already saved to this meal. Run analyze_meal again if you want to add it again.');
        const fresh = chosen.map((c) => ({ ...expand(c, proposal.photo, seed), ...(input.meal_time ? { itemTime: input.meal_time } : {}) }));
        const nextItems = clampLoggedItems([...prev, ...fresh]);
        const { history } = appendMealHistoryEntry(existing, nextItems, {
          kind: 'manual_add', actorId: t.id, actorName: t.name, actorRole: 'trainee',
          summary: `נוסף דרך סוכן AI (ניתוח ארוחה): ${fresh.map((f) => f.name).join(', ').slice(0, 120)}`,
        });
        const meal: LoggedMealEntry = { ...(existing ?? { mealSlotId: slotId, items: [], updatedAt: '' }), mealSlotId: slotId, items: nextItems, history, updatedAt: now.toISOString() };
        const nextDay: DailyLog = { ...day, meals: { ...(day.meals || {}), [slotId]: meal } };
        return {
          next: { ...t, logs: { ...(t.logs || {}), [date]: nextDay } },
          result: { ok: true, date, meal_slot_id: slotId, added: fresh.map(projectItem), slot_totals: totalsOf(nextItems), day_consumed: dayTotalsAll(nextDay), replayed: false },
        };
      },
    }
  );
}



export interface RecommendInput {
  meal_slot_id?: string;
  date?: string;
  target_macros?: { calories: number; protein: number; carbs: number; fat: number };
  meal_name?: string;
}

export async function recommendMealForAgent(traineeId: string, input: RecommendInput, ctx: AgentCallContext, now: Date = new Date()) {
  const loaded = await loadForRead(traineeId, ctx, now, 'ai:use', dayWindow(input.date, now));
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  const date = input.date ?? israelDateKey(now);
  if (!isValidDateKey(date)) return fail('INVALID_INPUT', 'date must be YYYY-MM-DD');
  let target = input.target_macros;
  let slotName = safeText(input.meal_name, 60);
  const slotId = safeText(input.meal_slot_id, 60);
  if (slotId) {
    const day = t.logs?.[date];
    const { slot } = resolveTraineeMealSlotForEditing(t, slotId, { date, dayType: day?.dayType });
    if (slot) {
      slotName = slotName || safeText(slot.name, 60);
      target = target ?? (slot.targets as MacroTargets | undefined);
    }
  }
  if (target) {
    const n = (v: unknown, max: number) => Math.max(0, Math.min(max, Number(v) || 0));
    target = { calories: n(target.calories, 2500), protein: n(target.protein, 250), carbs: n(target.carbs, 350), fat: n(target.fat, 150) };
  }
  const res = await callAppRoute(t, '/api/ai/recommend-meal', () => import('@/app/api/ai/recommend-meal/route'), {
    action: 'recommend', traineeId: t.id, ...(target ? { targetMacros: target } : {}),
    ...(slotName ? { mealName: slotName } : {}), ...(slotId ? { mealSlotId: slotId } : {}), date,
  });
  if (res.status === 429) return fail('UNAVAILABLE', safeText(res.json.error, 200) || 'Recommendation quota reached for now.');
  if (res.status >= 400) return fail(res.status < 500 ? 'INVALID_INPUT' : 'UNAVAILABLE', safeText(res.json.error, 240) || 'The recommendation failed');
  const options = (Array.isArray(res.json.options) ? (res.json.options as Array<Record<string, unknown>>) : []).slice(0, 4).map((o, i) => {
    const items = (Array.isArray(o.items) ? (o.items as LoggedFoodItem[]) : []).slice(0, MAX_ITEMS_PER_MEAL).map((x) => compact(x));
    return {
      option: i + 1,
      title: safeText(o.title, 120),
      why_it_fits: safeText(o.whyItFits, 240),
      items: items.map(view),
      totals: totalsOf(items.map((c) => ({ macros: c.m }) as LoggedFoodItem)),
      analysis_id: items.length ? signScopedBlob(PROPOSAL_SCOPE, { tid: t.id, photo: false, items, at: now.getTime() } satisfies Proposal, PROPOSAL_TTL_S) : undefined,
    };
  });
  return {
    ok: true as const,
    options,
    target: target ?? null,
    engine: safeText(res.json.engine, 40),
    is_fallback: Boolean(res.json.isAiFallback),
    summary: safeText(res.json.appliedContextSummary, 300),
    note: "Nothing was saved. Offer the options to the user; to save one, call commit_ai_analysis with that option's analysis_id.",
  };
}

export async function learnFoodPreferenceForAgent(traineeId: string, input: { text: string }, ctx: AgentCallContext, now: Date = new Date()) {
  const loaded = await loadForRead(traineeId, ctx, now, 'ai:use', NO_DAYS);
  if (!loaded.ok) return loaded;
  const text = safeText(input.text, 300);
  if (text.length < 3) return fail('INVALID_INPUT', 'text must describe a food preference (3-300 characters)');
  const res = await callAppRoute(loaded.t, '/api/ai/recommend-meal', () => import('@/app/api/ai/recommend-meal/route'), {
    action: 'learn-preference', traineeId, userFeedbackText: text,
  });
  if (res.status === 429) return fail('UNAVAILABLE', 'Quota reached for now.');
  if (res.status >= 400) return fail(res.status < 500 ? 'INVALID_INPUT' : 'UNAVAILABLE', safeText(res.json.error, 200) || 'Could not save the preference');
  return { ok: true as const, learned_rule: safeText(res.json.learnedRule, 200), rules_count: Array.isArray(res.json.aiLearnedPreferences) ? (res.json.aiLearnedPreferences as unknown[]).length : undefined };
}


/** GTIN check digit (EAN-8 / UPC-A / EAN-13 / GTIN-14). */
export function hasValidGtinChecksum(code: string): boolean {
  if (!/^\d+$/.test(code) || ![8, 12, 13, 14].includes(code.length)) return false;
  const d = code.split('').map(Number);
  const check = d.pop()!;
  const sum = d.reverse().reduce((a, v, i) => a + v * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

type BarcodeReader = (image: { buffer: Buffer; mime: string }) => Promise<string | null>;
let barcodeReaderOverride: BarcodeReader | null = null;
export function setBarcodeReaderForTests(r: BarcodeReader | null) {
  barcodeReaderOverride = r;
}

async function readBarcodeDigits(image: { buffer: Buffer; mime: string }): Promise<string | null> {
  if (barcodeReaderOverride) return barcodeReaderOverride(image);
  const apiKey = cleanGeminiKey(process.env.GEMINI_API_KEY);
  if (!apiKey) return null;
  const res = await callGeminiJson(
    apiKey,
    [
      { text: 'Read the product barcode number (the digits printed under the bars: EAN-13, EAN-8 or UPC-A) from this photo. Return JSON only: {"digits": "<digits only, empty string if you cannot read every digit with certainty>"}. Never guess a digit.' },
      { inlineData: { data: image.buffer.toString('base64'), mimeType: image.mime } },
    ],
    GEMINI_VISION_MODELS,
    { perAttemptTimeoutMs: 15_000, totalBudgetMs: 30_000, usageModule: 'mcp-barcode-photo' }
  );
  const digits = typeof res.parsed?.digits === 'string' ? res.parsed.digits : '';
  return normalizeBarcodeInput(digits);
}

/** Finds a product from a PHOTO of its barcode: the server reads the digits (charged to the AI quota), checks the check digit, then runs the normal barcode search. */
export async function searchFoodByBarcodePhotoForAgent(traineeId: string, input: { image_id: string; limit?: number }, ctx: AgentCallContext, now: Date = new Date()) {
  const loaded = await loadForRead(traineeId, ctx, now, 'ai:use', NO_DAYS);
  if (!loaded.ok) return loaded;
  const path = ownImagePath(traineeId, input.image_id);
  if (!path) return fail('INVALID_INPUT', 'image_id must be an id returned by upload_image');
  const stored = await loadStoredImage(path);
  if (!stored) return fail('NOT_FOUND', 'Image not found');
  const user = { id: traineeId, role: 'trainee' as const };
  const quota = await consumeRoleRateLimit(user, 'ai_analyze', 'persistent');
  if (!quota.allowed) return fail('UNAVAILABLE', safeText(quota.messageHe, 200) || 'AI quota reached for now. Read the digits yourself and call search_food with barcode.');
  let digits: string | null = null;
  try {
    digits = await readBarcodeDigits(stored);
  } catch {
    digits = null;
  }
  if (!digits) {
    await refundRoleRateLimit(user, 'ai_analyze').catch(() => undefined);
    return fail('NOT_FOUND', 'Could not read a barcode from this photo. Ask the user for a sharper close-up of the digits, or read them yourself and call search_food with barcode.');
  }
  if (!hasValidGtinChecksum(digits)) {
    await refundRoleRateLimit(user, 'ai_analyze').catch(() => undefined);
    return fail('NOT_FOUND', `The digits read from the photo (${digits}) fail the barcode check digit, so the reading is probably wrong. Ask for a sharper photo.`);
  }
  const found = await searchFoodForAgent(traineeId, { barcode: digits, limit: input.limit }, ctx, now);
  if (!found.ok) return found;
  return { ...found, barcode_read: digits };
}
