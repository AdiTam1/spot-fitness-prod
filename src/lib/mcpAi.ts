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
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import type { LoggedFoodItem, MacroTargets, LoggedMealEntry, DailyLog, TraineeProfile } from '@/types/nutrition';
import { SESSION_COOKIE_NAME, signScopedBlob, signSessionToken, verifyScopedBlob } from '@/lib/serverAuth';
import { israelDateKey } from '@/lib/mcpWater';
import type { AgentCallContext } from '@/lib/mcpGuard';
import { appendMealHistoryEntry } from '@/lib/mealHistory';
import { clampLoggedItems, MAX_ITEMS_PER_MEAL } from '@/lib/loggedItemClamp';
import { resolveTraineeMealSlotForEditing } from '@/lib/mealSlots';
import {
  agentWrite, dayTotalsAll, emptyDay, fail, fingerprint, loadForRead, projectItem, r1, safeText, totalsOf,
  type DiaryResult,
} from '@/lib/mcpDiary';
import { imageViewUrl, ownImagePath } from '@/lib/mcpMedia';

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
    g: Math.max(1, Math.min(3000, Math.round(Number(it.grams) || 0))),
    m: macros(it.macros),
    ...(it.per100g ? { p: macros(it.per100g) } : {}),
    ...(it.matchedCatalogId ? { c: String(it.matchedCatalogId).slice(0, 80) } : {}),
    ...(depth < 2 && it.components?.length ? { k: it.components.slice(0, 12).map((c) => compact(c, depth + 1)) } : {}),
  };
}

function expand(c: CompactItem, photo: boolean, depth = 0): LoggedFoodItem {
  const id = `mcp-${crypto.randomBytes(6).toString('hex')}`;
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
    ...(depth < 2 && c.k?.length ? { components: c.k.map((x) => expand(x, photo, depth + 1)) } : {}),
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
  };
}

export interface AnalyzeInput { text?: string; image_ids?: string[] }

export async function analyzeMealForAgent(
  traineeId: string,
  input: AnalyzeInput,
  ctx: AgentCallContext,
  now: Date = new Date()
): Promise<DiaryResult<Record<string, unknown>>> {
  const loaded = await loadForRead(traineeId, ctx, now, 'ai:use');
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

  const session = signSessionToken({ id: t.id, email: t.email, name: t.name, role: 'trainee', status: 'active', sv: Math.max(1, Number(t.sessionVersion) || 1) });
  const body = JSON.stringify({ mode: 'analyze', ...(text ? { textPrompt: text } : {}), ...(urls.length ? { imageDataUrls: urls } : {}) });
  const req = new NextRequest('http://internal.invalid/api/ai/analyze-meal', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${session}`, 'x-forwarded-for': '127.0.0.1' },
    body,
  });
  const { POST } = await import('@/app/api/ai/analyze-meal/route');
  const res = await POST(req);
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-JSON answer
  }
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
        const fresh = chosen.map((c) => ({ ...expand(c, proposal.photo), ...(input.meal_time ? { itemTime: input.meal_time } : {}) }));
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

