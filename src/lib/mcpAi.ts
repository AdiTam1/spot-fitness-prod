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
import type { AiChipQuantityEntry, AiContextParams, LoggedFoodItem, MacroTargets, LoggedMealEntry, DailyLog, TraineeProfile } from '@/types/nutrition';
import { needsWeightBasis, withServingTool } from '@/lib/servingToolContext';
import { otherVersions, switchVersion, type OtherVersion, type VersionKind } from '@/lib/itemVersions';
import { recalculateParentDish } from '@/lib/compositeDishes';
import { hasOilConflict, inferDropdownKind, mergeQuickChips, rebuildContextFields, type MergedQuickChip } from '@/lib/quickTags';
import { getQuickChipsContextForTrainee } from '@/lib/serverStore';
import { MAX_SCOPED_BLOB_LENGTH, sanitizeNumber, signScopedBlob, verifyScopedBlob } from '@/lib/serverAuth';
import { AI_CALL_TIMEOUT_MS, callAppRoute } from '@/lib/mcpInternalCall';
import { israelDateKey } from '@/lib/mcpWater';
import type { AgentCallContext } from '@/lib/mcpGuard';
import { AGENT_DEVICE_ID, appendMealHistoryEntry } from '@/lib/mealHistory';
import { clampLoggedItems, MAX_ITEMS_PER_MEAL } from '@/lib/loggedItemClamp';
import { MAX_AI_COMPONENTS, MAX_ITEM_GRAMS, MAX_ITEM_QUANTITY } from '@/lib/itemLimits';
import { resolveTraineeMealSlotForEditing } from '@/lib/mealSlots';
import {
  agentWrite, dayTotalsAll, dayWindow, emptyDay, fail, fingerprint, guardFail, isValidDateKey, loadForRead, NO_DAYS, projectItem, r1, safeText, totalsOf,
  type DiaryFail,
  type DiaryResult,
} from '@/lib/mcpDiary';
import { imageViewUrl, loadStoredImage, ownImagePath } from '@/lib/mcpMedia';
import { checkAgentCall } from '@/lib/mcpGuard';
import { acknowledgeCoachEdits, coachEditGate } from '@/lib/mcpCoachEdits';
import { keepPhotoMetas, mergeMealPhotoStore, resolveMealPhotos } from '@/lib/mealHistory';
import { searchFoodForAgent } from '@/lib/mcpDiary';
import { consumeRoleRateLimit, refundRoleRateLimit } from '@/lib/roleRateLimit';
import { cleanGeminiKey, callGeminiJson, GEMINI_VISION_MODELS } from '@/lib/geminiClient';
import { normalizeBarcodeInput } from '@/lib/barcode';
import { inedibleLabel, parseCatalogRefField, parseInedibleField, parsePrepFields, parseVariantField } from '@/lib/prepState';
import { buildAiScanExplanation, MAX_EXPLANATION_REASON, MAX_EXPLANATION_SUMMARY, stripItemReasons } from '@/lib/aiExplanation';

const MAX_IMAGES = 4;
const MAX_TEXT = 600;
/** Same limits as the app's own correction dialog / adjust-meal route. */
const MAX_CORRECTION_TEXT = 500;
const MAX_ROUTE_IMAGES = 8;
const MAX_MEAL_PHOTOS = 8;
const MAX_CORRECTION_HISTORY = 6;
const MAX_CORRECTION_BASE_ITEMS = 30;
/** A proposal waits this long for the user's OK (a chat reply can come hours later; under the 24 h photo sweep). */
export const PROPOSAL_TTL_S = 6 * 3600;

/** Compressed signed proposal, or null when even compressed it is over the length the commit would accept. */
function signProposal(p: Proposal): string | null {
  const token = signScopedBlob(PROPOSAL_SCOPE, p, PROPOSAL_TTL_S, { compress: true });
  return token.length <= MAX_SCOPED_BLOB_LENGTH ? token : null;
}
const TOO_LARGE_MSG =
  'This analysis is too large to save in one step. Split the meal: analyze fewer foods per call.';
/** Minutes before expiry at which the agent should remind the user to approve. */
const PROPOSAL_REMINDERS_MIN = [120, 30] as const;

function israelClock(d: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const v = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${v('year')}-${v('month')}-${v('day')} ${v('hour')}:${v('minute')}`;
}

/** Expiry of a proposal made at `now` and when to remind the user, for the agent (Israel time, like every MCP date). */
export function proposalExpiry(now: Date) {
  const end = new Date(now.getTime() + PROPOSAL_TTL_S * 1000);
  const reminders = PROPOSAL_REMINDERS_MIN.map((m) => ({ minutes_left: m, at_israel: israelClock(new Date(end.getTime() - m * 60_000)) }));
  return {
    expires_in_minutes: PROPOSAL_TTL_S / 60,
    expires_at: end.toISOString(),
    expires_at_israel: israelClock(end),
    remind_user_at: reminders,
    expiry_note:
      `This proposal can be saved until ${israelClock(end)} (Israel time). Tell the user the deadline now, and remind them to approve or decline ` +
      `${reminders.map((r) => `${r.minutes_left / 60 >= 1 ? `${r.minutes_left / 60} hours` : `${r.minutes_left} minutes`} before (${r.at_israel.slice(11)})`).join(' and again ')}, ` +
      'if your client lets you send a message or schedule a reminder; otherwise mention the deadline when the user next writes. After it expires the meal must be analysed again, which uses the AI quota again.',
  };
}
const PROPOSAL_SCOPE = 'mcp-ai-proposal';

/**
 * One proposed item, in short keys: the signed proposal travels through the agent, so it stays small (no prep text,
 * no images). n name, g grams, m macros, p per 100 g, c catalog id, u unit label, q quantity (in that unit),
 * ic input confidence (r reported / v visual estimate / c catalog), ut 1 = from the user's own text, k components,
 * cr component role (i ingredient / o cooking oil / s spice-and-sauce group / a sauce), sd the group's items with their
 * amounts ("שום 3 גרם"), ps prep state ("מבושל"), pa the same portion in the other state (l label, p per 100 g,
 * x grams ratio) for the app's swap button.
 */
interface CompactItem {
  n: string; g: number; m: MacroTargets; p?: MacroTargets; c?: string; q?: number; u?: string;
  ic?: 'r' | 'v' | 'c'; ut?: 1;
  cr?: 'i' | 'o' | 's' | 'a'; sd?: string[]; ps?: string; pa?: { l: string; p: MacroTargets; x: number };
  /** inedible part in the reported weight: part, edible fraction, included (1/0). */
  ie?: { l: string; f: number; i: 0 | 1 };
  /** composition variant: current label, other label, other per100g. */
  va?: { c: string; o: string; p: MacroTargets };
  /** generic catalog alternative: id, name, catalog per100g, AI per100g, applied (1/0). */
  cv?: { i: string; n: string; p: MacroTargets; x: 0 | 1 };
  /** The AI's free-text reason for this item (visualReason), shown on the meal page. */
  vr?: string;
  k?: CompactItem[];
}
const IC_SHORT: Record<string, CompactItem['ic']> = { reported: 'r', 'visual-estimate': 'v', catalog: 'c' };
const IC_LONG = { r: 'reported', v: 'visual-estimate', c: 'catalog' } as const;
const CR_SHORT: Record<string, CompactItem['cr']> = { ingredient: 'i', 'cooking-oil': 'o', 'spice-group': 's', sauce: 'a' };
const CR_LONG = { i: 'ingredient', o: 'cooking-oil', s: 'spice-group', a: 'sauce' } as const;
const PREP_DEPS = { sanitizeText: (v: unknown, max: number) => safeText(v, max), sanitizeNumber };
interface Proposal {
  tid: string;
  photo: boolean;
  items: CompactItem[];
  at: number;
  /** Storage paths of the images the proposal was made from: commit_ai_analysis attaches them to the meal. */
  im?: string[];
  /** Corrections already applied to this proposal (b: item names before, p: what the user asked), oldest first. */
  h?: { b: string[]; p: string }[];
  /** The proposal corrects a LOGGED meal: commit replaces that meal's items (d: date, s: slot, f: items fingerprint). */
  r?: { d: string; s: string; f: string };
  /** Foods the AI suggested but did not count (the app's "suggested" cards): saved only when picked with extra_indexes. */
  x?: CompactItem[];
  /** For the meal history entry, like the app records it: what the user asked (max 200 chars) and the AI engine. */
  pr?: string;
  e?: string;
  /** The AI's summary of the scan (with the items' reasons it is the meal page explanation). */
  sm?: string;
}

function macros(m: Partial<MacroTargets> | undefined): MacroTargets {
  return {
    calories: Math.max(0, Math.round(Number(m?.calories) || 0)),
    protein: r1(Math.max(0, Number(m?.protein) || 0)),
    carbs: r1(Math.max(0, Number(m?.carbs) || 0)),
    fat: r1(Math.max(0, Number(m?.fat) || 0)),
  };
}

/** Grams keep one decimal (7.5 g stays 7.5 g: nothing the user reported is rounded away). */
function clampGrams(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.max(0.1, Math.min(MAX_ITEM_GRAMS, Math.round(n * 10) / 10));
}

/** Test seam: the proposal round trip (compact -> expand) without the AI. */
export function proposalRoundTripForTests(it: LoggedFoodItem, photo = false): LoggedFoodItem {
  return expand(compact(it), photo, 'test');
}

/** Role, the spice/sauce group's items with their amounts, prep state and alternative: validated, small. */
function compactExtras(it: LoggedFoodItem): Pick<CompactItem, 'cr' | 'sd' | 'ps' | 'pa' | 'vr' | 'ie' | 'va' | 'cv'> {
  const vr = safeText(it.visualReason, MAX_EXPLANATION_REASON);
  const cr = CR_SHORT[String(it.componentRole)];
  const sd = Array.isArray(it.spiceDetails)
    ? it.spiceDetails.map((x) => safeText(x, 36)).filter(Boolean).slice(0, 15)
    : [];
  const prep = parsePrepFields(it as unknown as Record<string, unknown>, PREP_DEPS);
  const { inedible } = parseInedibleField(it as unknown as Record<string, unknown>, PREP_DEPS);
  const { variantAlternative: va } = parseVariantField(it as unknown as Record<string, unknown>, PREP_DEPS);
  const { catalogRef: cref } = parseCatalogRefField(it as unknown as Record<string, unknown>, PREP_DEPS);
  return {
    ...(cref ? { cv: { i: cref.id, n: cref.name, p: cref.otherPer100g, x: cref.applied ? 1 : 0 } } : {}),
    ...(va ? { va: { c: va.currentLabel, o: va.otherLabel, p: va.per100g } } : {}),
    ...(inedible ? { ie: { l: inedible.part, f: inedible.edibleFraction, i: inedible.included ? 1 : 0 } } : {}),
    ...(vr ? { vr } : {}),
    ...(cr ? { cr } : {}),
    ...(sd.length ? { sd } : {}),
    ...(prep.prepState ? { ps: prep.prepState } : {}),
    ...(prep.prepAlternative
      ? { pa: { l: prep.prepAlternative.stateLabel, p: prep.prepAlternative.per100g, x: prep.prepAlternative.gramsRatio } }
      : {}),
  };
}

function compact(it: LoggedFoodItem, depth = 0): CompactItem {
  const unit = safeText(it.unitLabel, 40);
  const qty = Number(it.quantity);
  const ic = IC_SHORT[String(it.inputConfidence)];
  const out: CompactItem = {
    n: safeText(it.name, 80) || 'פריט',
    g: clampGrams(it.grams),
    m: macros(it.macros),
    ...(it.per100g ? { p: macros(it.per100g) } : {}),
    ...(it.matchedCatalogId ? { c: String(it.matchedCatalogId).slice(0, 80) } : {}),
    // A plain gram unit is the default on expand; only a real serving unit is worth carrying.
    ...(unit && unit !== 'גרם' && Number.isFinite(qty) && qty > 0 ? { u: unit, q: Math.min(MAX_ITEM_QUANTITY, Math.round(qty * 100) / 100) } : {}),
    ...(ic ? { ic } : {}),
    ...(it.fromUserText === true ? { ut: 1 as const } : {}),
    ...compactExtras(it),
  };
  const comps = depth < 2 && Array.isArray(it.components) ? it.components : [];
  if (comps.length) {
    out.k = comps.slice(0, MAX_AI_COMPONENTS).map((c) => compact(c, depth + 1));
    // Cut components: the parent must equal the sum of what is kept, never keep the old total.
    if (comps.length > MAX_AI_COMPONENTS) {
      const sum = (f: (x: CompactItem) => number) => out.k!.reduce((a, x) => a + f(x), 0);
      out.m = macros({ calories: sum((x) => x.m.calories), protein: sum((x) => x.m.protein), carbs: sum((x) => x.m.carbs), fat: sum((x) => x.m.fat) });
      out.g = clampGrams(sum((x) => x.g));
      out.p = macros({ calories: (out.m.calories * 100) / out.g, protein: (out.m.protein * 100) / out.g, carbs: (out.m.carbs * 100) / out.g, fat: (out.m.fat * 100) / out.g });
      delete out.u;
      delete out.q;
    }
  }
  return out;
}

function expand(c: CompactItem, photo: boolean, seed: string, depth = 0): LoggedFoodItem {
  const id = `mcp-${crypto.createHash('sha256').update(`${seed}|${depth}|${c.n}|${c.g}|${c.m.calories}`).digest('hex').slice(0, 12)}`;
  return {
    id,
    name: c.n,
    unitLabel: c.u && c.q ? c.u : 'גרם',
    quantity: c.u && c.q ? c.q : c.g,
    grams: c.g,
    macros: c.m,
    ...(c.p ? { per100g: c.p } : {}),
    source: photo ? 'ai-photo' : 'ai-text',
    ...(c.c ? { matchedCatalogId: c.c } : {}),
    inputConfidence: c.ic && IC_LONG[c.ic] ? IC_LONG[c.ic] : photo ? 'visual-estimate' : 'reported',
    ...(c.ut === 1 ? { fromUserText: true } : {}),
    ...(c.cr && CR_LONG[c.cr] ? { componentRole: CR_LONG[c.cr] } : {}),
    ...(c.sd?.length ? { spiceDetails: c.sd } : {}),
    ...(c.ps ? { prepState: c.ps } : {}),
    ...(c.ps && c.pa ? { prepAlternative: { stateLabel: c.pa.l, per100g: c.pa.p, gramsRatio: c.pa.x } } : {}),
    ...(c.vr ? { visualReason: c.vr } : {}),
    ...(c.ie ? { inedible: { part: c.ie.l, edibleFraction: c.ie.f, included: c.ie.i === 1 } } : {}),
    ...(c.va ? { variantAlternative: { currentLabel: c.va.c, otherLabel: c.va.o, per100g: c.va.p } } : {}),
    ...(c.cv ? { catalogRef: { id: c.cv.i, name: c.cv.n, otherPer100g: c.cv.p, applied: c.cv.x === 1 } } : {}),
    ...(depth < 2 && c.k?.length ? { components: c.k.map((x) => expand(x, photo, `${seed}|${id}`, depth + 1)) } : {}),
  };
}

function versionsOf(c: CompactItem): { other_versions?: OtherVersion[] } {
  const v = c.k?.length ? [] : otherVersions(expand(c, false, 'view'));
  return v.length ? { other_versions: v } : {};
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
    ...(c.ps ? { prep_state: c.ps } : {}),
    ...versionsOf(c),
    ...(c.ie ? { weighed: inedibleLabel({ part: c.ie.l, edibleFraction: c.ie.f, included: c.ie.i === 1 }) } : {}),
    ...(c.va ? { variant: c.va.c, variant_other: c.va.o } : {}),
    ...(c.cv ? { catalog_alternative: { name: c.cv.n, calories_per_100g: c.cv.x === 1 ? c.p?.calories : c.cv.p.calories } } : {}),
    ...(c.sd?.length ? { includes: c.sd } : {}),
    ...(c.vr ? { ai_reason: c.vr } : {}),
    ...(c.k?.length
      ? {
          components: c.k.map((x) => ({
            name: x.n, grams: x.g, calories: x.m.calories,
            ...(x.ps ? { prep_state: x.ps } : {}),
            ...versionsOf(x),
            ...(x.ie ? { weighed: inedibleLabel({ part: x.ie.l, edibleFraction: x.ie.f, included: x.ie.i === 1 }) } : {}),
            ...(x.va ? { variant: x.va.c } : {}),
            ...(x.sd?.length ? { includes: x.sd } : {}),
          })),
        }
      : {}),
    ...itemValueWarning(c),
  };
}

const GRAMS_WARNING = 'The AI gave no amount for this; 100 g is only a placeholder. Ask the user for the real amount and correct it before saving.';
function incompleteWarning(json: Record<string, unknown>): {
  incomplete_warning?: string;
  grams_warning?: { items: string[]; message: string };
} {
  const inc = json.incomplete && typeof json.incomplete === 'object' ? (json.incomplete as Record<string, unknown>) : null;
  const parts: string[] = [];
  if (inc?.reason === 'cut') {
    const kept = Number(inc.kept);
    parts.push(
      `The AI answer was too long and was cut even after the server asked once for the rest: only ${Number.isFinite(kept) ? kept : 'the first'} complete items arrived, and there may have been more after them.`
    );
  }
  if (typeof inc?.componentsCutDish === 'string' && inc.componentsCutDish) {
    parts.push(`The dish "${safeText(inc.componentsCutDish, 60)}" had more than ${Number(inc.componentsKept) || 20} components; only the first ${Number(inc.componentsKept) || 20} were kept.`);
  }
  if (!inc && json.truncated === true) parts.push('The AI answer was cut; some items may be missing.');
  const missing = Array.isArray(json.gramsMissing) ? (json.gramsMissing as unknown[]).map((n) => safeText(n, 120)).filter(Boolean).slice(0, 20) : [];
  return {
    ...(parts.length
      ? { incomplete_warning: `${parts.join(' ')} Tell the user, compare the list with everything they said, and add what is missing (correct_meal_analysis or add_food_item).` }
      : {}),
    ...(missing.length ? { grams_warning: { items: missing, message: GRAMS_WARNING } } : {}),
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


/**
 * The app's AI quota answered 429. The per-minute window (3 a minute for a trainee) is hit by an agent that sends a
 * whole day meal by meal: say exactly how long to wait, so it waits and goes on instead of giving up.
 */
function quotaFail(json: Record<string, unknown>, otherwise: string) {
  const rl = json.rateLimit && typeof json.rateLimit === 'object' ? (json.rateLimit as Record<string, unknown>) : {};
  const win = typeof rl.window === 'string' ? rl.window : '';
  const wait = Math.max(1, Math.min(3600, Math.round(Number(rl.retryAfterSec) || 60)));
  const details = { rate_limit: { window: win || 'unknown', retry_after_seconds: wait } };
  if (win === 'minute') {
    return fail('UNAVAILABLE', `Per-minute AI limit reached. Nothing was lost: wait ${wait} seconds, then send this meal again.`, details);
  }
  return fail('UNAVAILABLE', `${safeText(json.error, 200) || 'AI quota reached for now.'} ${otherwise}`.trim(), details);
}

export interface AnalyzeInput extends DetailInput { text?: string; image_ids?: string[]; date?: string; meal_slot_id?: string; serving_tool_id?: string; weight_basis?: WeightBasisInput; meal_tags?: MealTagInput[];
  include_meal_photos?: boolean;
}
export interface DetailInput {
  /** The user said the text lists everything: the AI adds nothing (the app's checkbox). */
  listed_everything?: boolean;
  net_food_weight_grams?: number;
  image_details?: ImageDetailInput[];
}
export interface ImageDetailInput { image_id: string; kind: 'top_down' | 'side' | 'label' | 'other'; product_name?: string }
const IMAGE_ANGLE = { top_down: 'top-down', side: 'side-45', label: 'label', other: 'other' } as const;

export type WeightBasisInput = 'food_only' | 'with_tool';

/**
 * What the app's drawer sends next to the text and photos: the quick tags and the serving tool. Refused before any AI
 * call (no quota used): an unknown tag or tool, and a weight without saying whether it includes the tool, which the app
 * asks its user too.
 */
async function mealContextFor(
  t: TraineeProfile,
  input: { meal_tags?: MealTagInput[]; serving_tool_id?: string; weight_basis?: WeightBasisInput },
  text: string
) {
  const tags = await mealTagsFor(t, input.meal_tags);
  if (!tags.ok) return tags;
  // Like the app, the user's own units go with every request.
  const base = tags.context ?? (t.customFoodUnits?.length ? { customUnits: t.customFoodUnits } : undefined);
  const serving = servingToolFor(t, base, input.serving_tool_id, input.weight_basis, text);
  if (!serving.ok) return serving;
  return {
    ok: true as const,
    context: serving.context,
    info: { ...(tags.info ?? {}), ...(serving.info ? { serving_tool: serving.info } : {}) },
  };
}

export interface MealTagInput { tag: string; amount?: number; unit?: AiChipQuantityEntry['unit'] }

const tagKey = (v: unknown) => safeText(v, 60).replace(/["'״׳]/g, '').replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ').trim();

async function mealTagsFor(t: TraineeProfile, input: MealTagInput[] | undefined) {
  if (!input?.length) return { ok: true as const, context: undefined, info: undefined };
  const own = t.recentContextChips || [];
  let chips = mergeQuickChips(own, [], []);
  const find = (tag: string) => chips.find((c) => tagKey(c.label) === tagKey(tag));
  // Group and system tags cost a read, so only when a tag is not a built-in or own one.
  if (input.some((x) => !find(x.tag))) {
    const shared = await getQuickChipsContextForTrainee(t.groupId).catch(() => null);
    if (shared) chips = mergeQuickChips(own, shared.groupQuickChips, shared.globalQuickChips);
  }
  const labels: string[] = [];
  const quantities: Record<string, AiChipQuantityEntry> = {};
  const picked: MergedQuickChip[] = [];
  for (const x of input) {
    const chip = find(x.tag);
    if (!chip) {
      return fail('INVALID_INPUT', `There is no meal tag "${safeText(x.tag, 60)}". Tags: ${chips.slice(0, 24).map((c) => safeText(c.label, 60)).join(' | ')}. Anything else goes in the text. No AI quota was used.`);
    }
    if (labels.includes(chip.label)) return fail('INVALID_INPUT', `The tag "${safeText(chip.label, 60)}" is given twice`);
    if ((x.amount === undefined) !== (x.unit === undefined)) return fail('INVALID_INPUT', 'A tag amount needs both amount and unit');
    if (x.amount !== undefined && x.unit) {
      if (!inferDropdownKind(chip)) return fail('INVALID_INPUT', `The tag "${safeText(chip.label, 60)}" takes no amount; write it in the text`);
      if (!(x.amount > 0)) return fail('INVALID_INPUT', 'A tag amount must be above 0');
      quantities[chip.label] = { amount: x.amount, unit: x.unit };
    }
    labels.push(chip.label);
    picked.push(chip);
  }
  // One meal has one source field: with two, the last would silently win.
  if (picked.filter((c) => c.category === 'source').length > 1) {
    return fail('INVALID_INPUT', 'Only one source tag per meal. If foods came from different places, say it per food in the text');
  }
  return {
    ok: true as const,
    context: rebuildContextFields({ customUnits: t.customFoodUnits || [] }, labels, quantities, new Map(chips.map((c) => [c.label, c]))),
    info: {
      meal_tags: labels.map((l) => ({ tag: safeText(l, 60), ...(quantities[l] ?? {}) })),
      ...(hasOilConflict(labels)
        ? { meal_tags_note: 'The tags contradict each other (no oil, and oil or frying): the AI counted oil. Ask the user which is right; if it differs per food, say it in the text instead.' }
        : {}),
    },
  };
}

function servingToolFor(t: TraineeProfile, base: AiContextParams | undefined, rawId: string | undefined, basis: WeightBasisInput | undefined, text: string) {
  if (rawId === undefined) {
    if (basis !== undefined) return fail('INVALID_INPUT', 'weight_basis goes with serving_tool_id. Without a saved tool, say in the text whether the weight includes the plate');
    return { ok: true as const, context: base, info: undefined };
  }
  const tool = (t.customServingTools || []).find((x) => x.id === rawId);
  if (!tool) return fail('INVALID_INPUT', 'serving_tool_id does not exist (see serving_tools in get_preferences)');
  const context: AiContextParams = {
    ...withServingTool(base ?? {}, tool, t.customFoodUnits || []),
    ...(basis ? { reportedWeightBasis: basis === 'with_tool' ? ('with-tool' as const) : ('food-only' as const) } : {}),
  };
  if (needsWeightBasis(context, text)) {
    return fail(
      'INVALID_INPUT',
      'weight_basis is missing: the text or a tag has a weight and the food was in a serving tool. Unless the user already said it, ask them whether the weight they gave or estimated is the food only or includes the tool, then send again with weight_basis food_only or with_tool. Do not guess. No AI quota was used.'
    );
  }
  return {
    ok: true as const,
    context,
    info: {
      id: tool.id,
      name: safeText(tool.name, 60),
      weight_basis: basis ?? null,
      ...(basis === 'with_tool' && !tool.emptyWeightGrams
        ? { note: 'The empty weight of this tool is not saved, so the AI estimated it. Tell the user; if they weigh it empty, save it with upsert_serving_tool (empty_weight_grams).' }
        : {}),
    },
  };
}

/** The app's form details that are not tags: "listed everything", net food weight, what each photo shows. */
function detailContextFor(traineeId: string, input: DetailInput, text: string, urls: string[]): { ok: true; context: AiContextParams } | DiaryFail {
  if (input.listed_everything && !text) return fail('INVALID_INPUT', 'listed_everything needs text that lists everything the user ate');
  const angles: NonNullable<AiContextParams['imageAngles']> = urls.map(() => 'other');
  const products: (string | undefined)[] = urls.map(() => undefined);
  for (const d of input.image_details || []) {
    const path = ownImagePath(traineeId, d.image_id);
    const k = path ? urls.indexOf(imageViewUrl(path)) : -1;
    if (k < 0) return fail('INVALID_INPUT', 'image_details: every image_id must be one of the images of this call');
    const product = safeText(d.product_name, 80);
    if (product && d.kind !== 'label') return fail('INVALID_INPUT', 'image_details: product_name goes with kind label');
    angles[k] = IMAGE_ANGLE[d.kind];
    products[k] = product || undefined;
  }
  return {
    ok: true,
    context: {
      ...(input.listed_everything ? { strictUserList: true } : {}),
      ...(input.net_food_weight_grams ? { netFoodWeightGrams: Math.round(input.net_food_weight_grams) } : {}),
      ...(input.image_details?.length ? { imageAngles: angles, ...(products.some(Boolean) ? { imageLabelProducts: products } : {}) } : {}),
    },
  };
}

const MAX_EXTRAS = 10;

/** Too big with the suggestions = signed without them (their numbers are still shown); null = too big anyway. */
function signWithExtras(extras: CompactItem[], p: Proposal): string | null {
  return (extras.length ? signProposal({ ...p, x: extras }) : null) ?? signProposal(p);
}

function extrasView(extras: CompactItem[]) {
  if (!extras.length) return {};
  return {
    suggested_extras: extras.map(view),
    suggested_extras_note:
      'The AI thinks these may also be in the meal. They are NOT in items or totals. Ask the user about each; save the ones they confirm with commit_ai_analysis extra_indexes (or add_food_item). Never add them without asking.',
  };
}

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
  const paths: string[] = [];
  for (const id of rawIds) {
    const p = ownImagePath(traineeId, id);
    if (!p) return fail('INVALID_INPUT', 'image_ids must be ids returned by upload_image');
    if (!paths.includes(p)) paths.push(p);
  }
  const urls = paths.map(imageViewUrl);
  if (!text && urls.length === 0) return fail('INVALID_INPUT', 'Give text, image_ids, or both');
  // Optional meal context, like the app's drawer: the route then sees what is already logged in that meal (and does
  // not propose it again). proposeOnly: the route must not write; commit_ai_analysis saves after the user agreed.
  // No extra load: the route reads this trainee once per call either way.
  const slotId = input.meal_slot_id === undefined ? '' : safeText(input.meal_slot_id, 60);
  if (input.meal_slot_id !== undefined && !slotId) return fail('INVALID_INPUT', 'meal_slot_id must be a slot_id from get_day');
  const mealDate = input.date ?? israelDateKey(now);
  if (slotId && !isValidDateKey(mealDate)) return fail('INVALID_INPUT', 'date must be YYYY-MM-DD');
  const meal = await mealContextFor(t, input, text);
  if (!meal.ok) return meal;
  if (input.include_meal_photos && !slotId) return fail('INVALID_INPUT', 'include_meal_photos needs meal_slot_id (the meal whose photos are added)');
  const details = detailContextFor(traineeId, input, text, paths.map(imageViewUrl));
  if (!details.ok) return details;
  const contextParams: AiContextParams = {
    ...meal.context,
    ...details.context,
    ...(input.include_meal_photos ? { includePreviousMealPhotos: true } : {}),
  };

  const res = await callAppRoute(t, '/api/ai/analyze-meal', () => import('@/app/api/ai/analyze-meal/route'), {
    mode: 'analyze', ...(text ? { textPrompt: text } : {}), ...(urls.length ? { imageDataUrls: urls } : {}),
    ...(Object.keys(contextParams).length ? { contextParams } : {}),
    clientBudgetMs: AI_CALL_TIMEOUT_MS - 2_000,
    ...(slotId ? { traineeId: t.id, date: mealDate, mealSlotId: slotId, proposeOnly: true } : {}),
  });
  const json = res.json;
  if (res.status === 429) return quotaFail(json, 'Try again later or add the foods with search_food.');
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
  const extras = (Array.isArray(json.suggestedExtras) ? (json.suggestedExtras as LoggedFoodItem[]) : []).slice(0, MAX_EXTRAS).map((x) => compact(x));
  const analysisId = items.length || extras.length
    ? signWithExtras(extras, {
        tid: t.id, photo, items, at: now.getTime(), ...(paths.length ? { im: paths } : {}),
        ...(text ? { pr: text.slice(0, 200) } : {}), ...(json.engine ? { e: safeText(json.engine, 40) } : {}),
        ...(json.summary ? { sm: safeText(json.summary, MAX_EXPLANATION_SUMMARY) } : {}),
      })
    : undefined;
  if (analysisId === null) return fail('INVALID_INPUT', TOO_LARGE_MSG);
  return {
    ok: true,
    engine: safeText(json.engine, 40),
    is_fallback: Boolean(json.isAiFallback),
    summary: safeText(json.summary, 400),
    items: items.map(view),
    totals: totalsOf(items.map((c) => ({ macros: c.m }) as LoggedFoodItem)),
    ...extrasView(extras),
    ...meal.info,
    ...(analysisId ? { analysis_id: analysisId, ...proposalExpiry(now) } : {}),
    ...(questions.length ? { clarification_questions: questions } : {}),
    ...incompleteWarning(json),
    note: 'Nothing was saved. Show the user the items and totals; after they agree call commit_ai_analysis (it also attaches the analysed photos to the meal). If the user says something is wrong, call correct_meal_analysis with this analysis_id. If clarification_questions exist, ask the user and call analyze_meal again with the answers added to the text.',
  };
}

// ───────────────────────────── correction ─────────────────────────────

/** Fingerprint of a logged meal's items: a correction proposal may only replace the exact version it was made from. */
function mealItemsFingerprint(items: LoggedFoodItem[] | undefined): string {
  return fingerprint((items || []).map((it) => [it.id, Number(it.grams) || 0, Number(it.macros?.calories) || 0, it.name]));
}

export interface CorrectInput extends DetailInput {
  analysis_id?: string;
  meal_slot_id?: string;
  date?: string;
  text?: string;
  image_ids?: string[];
  item_indexes?: number[];
  item_ids?: string[];
  serving_tool_id?: string;
  weight_basis?: WeightBasisInput;
  meal_tags?: MealTagInput[];
}

/**
 * The app's "correct with AI" for agents: the same `/api/ai/analyze-meal` handler in `adjust-meal` mode the
 * correction dialog uses (same prompt, grounding, quota, image validation). The source is either a proposal
 * (analysis_id from analyze_meal / recommend_meal / an earlier correction) or a meal already in the diary. New images
 * are marked as new for the model; the original photos are sent as context, like the app does. Nothing is saved: the
 * answer is a new analysis_id for commit_ai_analysis (which replaces the logged meal's items when that was the source).
 */
/** Words that ask to take something out ("no oil", "תוריד את השמן"). Only decides whether the hint is shown. */
const REMOVAL_WORDS_RE = /(?:^|\s)(?:בלי|ללא|תוריד|תורידי|להוריד|הורד|תסיר|תסירי|להסיר|הסר|תמחק|תמחקי|למחוק|מחק|לא הי(?:ה|תה|יתה|ו))(?=\s|$|[.,])|\b(?:no|without|remove|delete|take out)\b/i;

const leafCount = (items: ReadonlyArray<{ components?: unknown[] }>): number =>
  items.reduce((n, it) => n + (it.components?.length || 1), 0);

/**
 * A correction of a LOGGED meal that looks like a plain removal: remove_food_item does it without touching the rest.
 * It travels in the result, so it also reaches agents that still hold old tool descriptions.
 */
export function removalRoutingHint(text: string, before: ReadonlyArray<{ components?: unknown[] }>, after: ReadonlyArray<{ components?: unknown[] }>) {
  if (!REMOVAL_WORDS_RE.test(text) && leafCount(after) >= leafCount(before)) return undefined;
  return {
    code: 'USE_REMOVE_FOOD_ITEM',
    tool: 'remove_food_item',
    message:
      'If the user only wants to take out an item or one part of a dish, do NOT commit this proposal (it replaces the whole meal and may change other items): use remove_food_item with item_id, and for a part also component_path = [the part id] (both ids are in get_day). If your remove_food_item has no component_path, ask the user to refresh the SPOT connection. For any other correction go on as usual.',
  };
}

export async function correctMealAnalysisForAgent(
  traineeId: string,
  input: CorrectInput,
  ctx: AgentCallContext,
  now: Date = new Date()
): Promise<DiaryResult<Record<string, unknown>>> {
  const fromProposal = typeof input.analysis_id === 'string' && input.analysis_id.length > 0;
  const fromMeal = typeof input.meal_slot_id === 'string' && input.meal_slot_id.length > 0;
  if (fromProposal === fromMeal) {
    return fail('INVALID_INPUT', 'Give exactly one source: analysis_id (a proposal not saved yet) or meal_slot_id (+ date) of a meal already logged');
  }
  const text = typeof input.text === 'string' ? input.text.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩<>]/g, ' ').trim() : '';
  if (text.length > MAX_CORRECTION_TEXT) return fail('INVALID_INPUT', `text is limited to ${MAX_CORRECTION_TEXT} characters`);
  const rawIds = Array.isArray(input.image_ids) ? input.image_ids : [];
  if (rawIds.length > MAX_IMAGES) return fail('INVALID_INPUT', `At most ${MAX_IMAGES} new images per correction`);
  const newPaths: string[] = [];
  for (const id of rawIds) {
    const p = ownImagePath(traineeId, id);
    if (!p) return fail('INVALID_INPUT', 'image_ids must be ids returned by upload_image');
    if (!newPaths.includes(p)) newPaths.push(p);
  }
  if (!text && newPaths.length === 0) return fail('INVALID_INPUT', 'Say what is wrong (text), add new image_ids, or both');

  const date = input.date ?? israelDateKey(now);
  if (fromMeal && !isValidDateKey(date)) return fail('INVALID_INPUT', 'date must be YYYY-MM-DD');
  const loaded = await loadForRead(traineeId, ctx, now, 'ai:use', fromMeal ? dayWindow(date, now) : NO_DAYS);
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  if (fromMeal) {
    const denied = checkAgentCall(t, ctx, 'diary:read', now.getTime());
    if (denied) return guardFail(denied);
  }
  const meal = await mealContextFor(t, input, text);
  if (!meal.ok) return meal;

  let baseItems: LoggedFoodItem[];
  let contextUrls: string[];
  let priorPaths: string[] = [];
  let priorExtras: CompactItem[] = [];
  let history: { b: string[]; p: string }[] = [];
  let replaceRef: Proposal['r'];
  let wasPhoto = false;
  let selectedIds: string[] | undefined;
  if (fromProposal) {
    if (input.item_ids?.length) return fail('INVALID_INPUT', 'item_ids is for a logged meal; for an analysis_id use item_indexes');
    const proposal = verifyScopedBlob<Proposal>(PROPOSAL_SCOPE, input.analysis_id!);
    if (!proposal || proposal.tid !== traineeId || !Array.isArray(proposal.items) || proposal.items.length === 0) {
      return fail('INVALID_INPUT', 'analysis_id is invalid or expired. Run analyze_meal again (a proposal can be saved for 6 hours).');
    }
    priorExtras = proposal.x || [];
    const seed = `${proposal.at}|${traineeId}`;
    baseItems = proposal.items.map((c) => expand(c, proposal.photo, seed));
    priorPaths = (proposal.im || []).map((p) => ownImagePath(traineeId, p)).filter((p): p is string => Boolean(p));
    contextUrls = priorPaths.map(imageViewUrl);
    history = Array.isArray(proposal.h) ? proposal.h : [];
    replaceRef = proposal.r;
    wasPhoto = proposal.photo;
    if (input.item_indexes?.length) {
      const idx = [...new Set(input.item_indexes)].filter((i) => Number.isInteger(i) && i >= 0 && i < baseItems.length);
      if (!idx.length) return fail('INVALID_INPUT', 'item_indexes match no item of this analysis');
      selectedIds = idx.map((i) => baseItems[i].id);
    }
  } else {
    if (input.item_indexes?.length) return fail('INVALID_INPUT', 'item_indexes is for an analysis_id; for a logged meal use item_ids from get_day');
    const slotId = safeText(input.meal_slot_id, 60);
    const meal = t.logs?.[date]?.meals?.[slotId];
    if (!meal || !Array.isArray(meal.items) || meal.items.length === 0) {
      return fail('NOT_FOUND', 'That meal has no items to correct (see get_day). For a new meal use analyze_meal.');
    }
    baseItems = meal.items;
    contextUrls = resolveMealPhotos(meal);
    wasPhoto = contextUrls.length > 0 || meal.items.some((it) => it.source === 'ai-photo');
    // Meal history is newest first; the route wants the last corrections oldest first.
    history = (meal.history || [])
      .filter((h) => h.aiDetail?.adjustmentPrompt)
      .slice(0, MAX_CORRECTION_HISTORY)
      .reverse()
      .map((h) => ({ b: [], p: safeText(h.aiDetail!.adjustmentPrompt, 240) }));
    replaceRef = { d: date, s: slotId, f: mealItemsFingerprint(meal.items) };
    if (input.item_ids?.length) {
      const known = new Set(meal.items.map((it) => it.id));
      selectedIds = [...new Set(input.item_ids.map((id) => safeText(id, 80)))].filter((id) => known.has(id));
      if (!selectedIds.length) return fail('INVALID_INPUT', 'item_ids match no item of that meal (see get_day)');
    }
  }

  // The route corrects at most 30 base items and would silently drop the rest.
  if (baseItems.length > MAX_CORRECTION_BASE_ITEMS) {
    return fail('INVALID_INPUT', `More than ${MAX_CORRECTION_BASE_ITEMS} items cannot be corrected with AI at once; fix single items with update_food_item instead`);
  }
  const newUrls = newPaths.map(imageViewUrl);
  // New images first, so they survive the route's 8-image cap; then the photos the meal / proposal was made from.
  const imageUrls = [...new Set([...newUrls, ...contextUrls])].slice(0, MAX_ROUTE_IMAGES);
  const details = detailContextFor(traineeId, input, text, imageUrls);
  if (!details.ok) return details;
  const res = await callAppRoute(t, '/api/ai/analyze-meal', () => import('@/app/api/ai/analyze-meal/route'), {
    mode: 'adjust-meal',
    clientBudgetMs: AI_CALL_TIMEOUT_MS - 2_000,
    baseItems,
    ...(text ? { adjustmentPrompt: text } : {}),
    ...(selectedIds ? { selectedTargetIds: selectedIds } : {}),
    ...(history.length ? { correctionHistory: history.map((h) => ({ beforeNames: h.b, prompt: h.p })) } : {}),
    ...(imageUrls.length ? { imageDataUrls: imageUrls } : {}),
    ...(meal.context || newUrls.length
      ? { contextParams: { ...meal.context, ...details.context, ...(newUrls.length ? { correctionPhotoUrls: newUrls } : {}) } }
      : {}),
    // A logged meal: same meal context as the app's correction (its history timeline), but the route writes nothing.
    ...(replaceRef ? { traineeId: t.id, date: replaceRef.d, mealSlotId: replaceRef.s, proposeOnly: true } : {}),
  });
  const json = res.json;
  if (res.status === 429) return quotaFail(json, 'Fix the items with update_food_item instead.');
  if (res.status >= 400) {
    const msg = safeText(json.error, 240) || 'The correction failed';
    return fail(res.status < 500 ? 'INVALID_INPUT' : 'UNAVAILABLE', msg);
  }
  const items = (Array.isArray(json.items) ? (json.items as LoggedFoodItem[]) : []).slice(0, MAX_ITEMS_PER_MEAL).map((x) => compact(x));
  if (items.length === 0) {
    return fail('INVALID_INPUT', 'The correction removed every item. To empty a meal, remove the items with remove_food_item after the user confirmed.');
  }
  const photo = wasPhoto || newPaths.length > 0;
  const im = [...new Set([...priorPaths, ...newPaths])].slice(0, MAX_MEAL_PHOTOS);
  const nextHistory = [
    ...history,
    { b: baseItems.slice(0, 15).map((it) => safeText(it.name, 60)), p: safeText(text || `[${newPaths.length} new photos]`, 240) },
  ].slice(-MAX_CORRECTION_HISTORY);
  // Suggestions the user has not answered stay with the proposal, except those the correction already added.
  const names = new Set(items.flatMap((c) => [c.n, ...(c.k || []).map((k) => k.n)]));
  const extras = priorExtras.filter((c) => !names.has(c.n));
  const analysisId = signWithExtras(extras, {
      tid: t.id,
      photo,
      items,
      at: now.getTime(),
      ...(im.length ? { im } : {}),
      h: nextHistory,
      ...(replaceRef ? { r: replaceRef } : {}),
      ...(json.engine ? { e: safeText(json.engine, 40) } : {}),
      ...(json.summary ? { sm: safeText(json.summary, MAX_EXPLANATION_SUMMARY) } : {}),
    });
  if (analysisId === null) return fail('INVALID_INPUT', TOO_LARGE_MSG);
  const routingHint = replaceRef ? removalRoutingHint(text, baseItems, Array.isArray(json.items) ? (json.items as LoggedFoodItem[]) : []) : undefined;
  const replaces = replaceRef ? { date: replaceRef.d, meal_slot_id: replaceRef.s } : undefined;
  return {
    ok: true,
    engine: safeText(json.engine, 40),
    is_fallback: Boolean(json.isAiFallback),
    summary: safeText(json.summary, 400),
    items: items.map(view),
    totals: totalsOf(items.map((c) => ({ macros: c.m }) as LoggedFoodItem)),
    ...extrasView(extras),
    ...meal.info,
    analysis_id: analysisId,
    ...proposalExpiry(now),
    ...(replaces ? { replaces_meal: replaces } : {}),
    ...(routingHint ? { routing_hint: routingHint } : {}),
    ...incompleteWarning(json),
    note: replaces
      ? `Nothing was saved. Show the user the corrected meal (it is the WHOLE meal). After they agree call commit_ai_analysis with this analysis_id, meal_slot_id ${replaces.meal_slot_id} and date ${replaces.date}: it REPLACES that meal's items; the old version stays in the meal history.`
      : 'Nothing was saved. The previous analysis_id is superseded: show the user the corrected items and, after they agree, commit only this analysis_id. Correct again with this analysis_id if something is still wrong.',
  };
}

export interface CommitInput {
  analysis_id: string;
  meal_slot_id: string;
  idempotency_key: string;
  date?: string;
  item_indexes?: number[];
  extra_indexes?: number[];
  switch_versions?: SwitchVersionInput[];
  meal_time?: string;
  /** Default true: attach the photos the analysis was made from to the meal, like the app does. */
  attach_photos?: boolean;
  /** Only for a correction that replaces a logged meal, after the user decided on a COACH_EDIT_UNSEEN dilemma. */
  coach_edit_decision_token?: string;
}

/**
 * Which of the proposal's images can be attached to the meal. An upload is attachable while this trainee's upload
 * list still tracks it (tracked = not swept yet, so the file exists; "general" uploads are swept after a day). Taking it
 * off the list hands it to the diary, exactly like an attached "meal" upload after its week: no copy, no bytes moved.
 * A photo the app stored in the meal folder (not tracked) is attachable as is. Max 8 photos per meal, like the app.
 */
function planPhotoAttach(
  t: TraineeProfile,
  traineeId: string,
  paths: string[] | undefined,
  currentUrls: string[]
): { urls: string[]; attachedPaths: string[]; skipped: number; full: boolean } {
  const tracked = new Set((t.agentUploads || []).map((e) => e.path));
  const urls = [...currentUrls];
  const attachedPaths: string[] = [];
  let skipped = 0;
  let full = false;
  for (const raw of paths || []) {
    const p = ownImagePath(traineeId, raw);
    if (!p) { skipped++; continue; }
    const url = imageViewUrl(p);
    if (urls.includes(url)) continue;
    if (!tracked.has(p) && !p.startsWith(`trainees/${traineeId}/meal/`)) { skipped++; continue; }
    if (urls.length >= MAX_MEAL_PHOTOS) { full = true; skipped++; continue; }
    urls.push(url);
    attachedPaths.push(p);
  }
  return { urls, attachedPaths, skipped, full };
}

function sameItem(a: LoggedFoodItem, c: CompactItem): boolean {
  return (
    safeText(a.name, 80) === c.n &&
    clampGrams(a.grams) === c.g &&
    Math.round(Number(a.macros?.calories) || 0) === c.m.calories
  );
}

export interface SwitchVersionInput { item_index: number; component_index?: number; switch: VersionKind; grams?: number }

/** The app's one-tap switches, on the proposal. Only changed items are new objects. Returns an error text when impossible. */
function applySwitches(items: CompactItem[], switches: SwitchVersionInput[] | undefined): CompactItem[] | string {
  const out = [...items];
  for (const s of switches || []) {
    const c = out[s.item_index];
    const k = s.component_index;
    const where = `item ${s.item_index}${k === undefined ? '' : `, component ${k}`}`;
    if (!c || (k !== undefined && !c.k?.[k])) return `switch_versions: there is no ${where} in this analysis`;
    const full = expand(c, false, 'switch');
    const next = switchVersion(k === undefined ? full : full.components![k], s.switch, s.grams);
    if (!next) return `switch_versions: ${where} has no other version of kind ${s.switch} (see other_versions)`;
    if (k === undefined) out[s.item_index] = compact(next);
    else {
      const components = full.components!.map((x, i) => (i === k ? next : x));
      out[s.item_index] = compact({ ...recalculateParentDish({ ...full, components }), components });
    }
  }
  return out;
}

type CommitResult = {
  date: string;
  meal_slot_id: string;
  added: ReturnType<typeof projectItem>[];
  replaced: boolean;
  photos_attached: number;
  photos_note?: string;
  slot_totals: MacroTargets;
  day_consumed: MacroTargets;
  replayed: boolean;
};

export async function commitAiAnalysisForAgent(traineeId: string, input: CommitInput, ctx: AgentCallContext, now: Date = new Date()) {
  const proposal = verifyScopedBlob<Proposal>(PROPOSAL_SCOPE, input.analysis_id);
  if (!proposal || proposal.tid !== traineeId || !Array.isArray(proposal.items)) {
    return fail('INVALID_INPUT', 'analysis_id is invalid or expired. Run analyze_meal again (a proposal can be saved for 6 hours).');
  }
  const slotId = safeText(input.meal_slot_id, 60);
  if (!slotId) return fail('INVALID_INPUT', 'meal_slot_id is required (see get_day.slots)');
  if (input.meal_time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.meal_time)) return fail('INVALID_INPUT', 'meal_time must be HH:MM');
  const replace = proposal.r;
  const date = input.date ?? (replace ? replace.d : israelDateKey(now));
  if (replace) {
    if (slotId !== replace.s || date !== replace.d) {
      return fail('INVALID_INPUT', `This analysis corrects the meal ${replace.s} of ${replace.d}; commit it with that meal_slot_id and date`);
    }
    if (input.item_indexes?.length) return fail('INVALID_INPUT', 'A correction of a logged meal is saved whole; item_indexes is not allowed. Correct again to drop items.');
  }
  const idx = !replace && Array.isArray(input.item_indexes) && input.item_indexes.length
    ? [...new Set(input.item_indexes)].filter((i) => Number.isInteger(i) && i >= 0 && i < proposal.items.length)
    : proposal.items.map((_, i) => i);
  if (!idx.length && (input.item_indexes?.length || !input.extra_indexes?.length)) return fail('INVALID_INPUT', 'item_indexes match no item of this analysis');
  const extraIdx = [...new Set(input.extra_indexes || [])];
  if (extraIdx.some((i) => !proposal.x?.[i])) return fail('INVALID_INPUT', 'extra_indexes match no suggested_extras of this analysis. Add that food with add_food_item');
  const switched = applySwitches(proposal.items, input.switch_versions);
  if (typeof switched === 'string') return fail('INVALID_INPUT', switched);
  const chosen = [...idx.map((i) => switched[i]), ...extraIdx.map((i) => proposal.x![i])];
  const attachPhotos = input.attach_photos !== false;
  const action = `mcp.commit_ai_analysis:${fingerprint([date, slotId, chosen, input.meal_time ?? '', replace ? replace.f : '', attachPhotos ? proposal.im ?? [] : []])}`;

  return agentWrite<CommitResult>(
    traineeId, ctx, now,
    {
      key: input.idempotency_key,
      action,
      date,
      replay: (t) => ({
        ok: true, date, meal_slot_id: slotId, added: [], replaced: Boolean(replace), photos_attached: 0,
        slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []),
        day_consumed: dayTotalsAll(t.logs?.[date]),
        replayed: true,
      }),
      apply: (t: TraineeProfile) => {
        const day = t.logs?.[date] ?? emptyDay(t, date);
        const existing = day.meals?.[slotId];
        const { isOrphan } = resolveTraineeMealSlotForEditing(t, slotId, { date, dayType: day.dayType });
        if (isOrphan && !existing) return fail('UNKNOWN_SLOT', 'meal_slot_id is not a slot of this trainee on that date (see get_day.slots for the same date)');
        const prev = existing?.items || [];
        const seed = `${proposal.at}|${t.id}`;
        let nextItems: LoggedFoodItem[];
        let fresh: LoggedFoodItem[];
        let clearedCoach = false;
        if (replace) {
          if (!existing || mealItemsFingerprint(prev) !== replace.f) {
            return fail('MEAL_CHANGED', 'The meal changed after this correction was made, so nothing was saved. Run correct_meal_analysis again on the meal as it is now.');
          }
          const gate = coachEditGate({ traineeId, date, slotId, meal: existing, token: input.coach_edit_decision_token, tool: 'commit_ai_analysis', requestSummary: `replace the whole meal with the corrected AI analysis (${chosen.length} items)` });
          if ('block' in gate) return gate.block;
          clearedCoach = gate.cleared;
          // An item the correction left untouched keeps its id, time and source; the rest are new.
          const unused = [...prev];
          const prevTimeByName = new Map(prev.filter((p) => p.itemTime).map((p) => [safeText(p.name, 80), p.itemTime!]));
          const merged = chosen.map((c) => {
            const k = proposal.items.includes(c) ? unused.findIndex((p) => sameItem(p, c)) : -1;
            if (k >= 0) return { kept: true, item: unused.splice(k, 1)[0] };
            const item = expand(c, proposal.photo, seed);
            const time = input.meal_time || prevTimeByName.get(c.n);
            return { kept: false, item: time ? { ...item, itemTime: time } : item };
          });
          fresh = merged.filter((m) => !m.kept).map((m) => m.item);
          nextItems = clampLoggedItems(merged.map((m) => m.item));
        } else {
          if (prev.length + chosen.length > MAX_ITEMS_PER_MEAL) return fail('MEAL_FULL', 'This meal does not have room for these items');
          if (chosen.some((c) => prev.some((p) => p.id === expand(c, proposal.photo, seed).id))) return fail('IDEMPOTENCY_CONFLICT', 'This analysis was already saved to this meal. Run analyze_meal again if you want to add it again.');
          fresh = chosen.map((c) => ({ ...expand(c, proposal.photo, seed), ...(input.meal_time ? { itemTime: input.meal_time } : {}) }));
          nextItems = clampLoggedItems([...prev, ...fresh]);
        }

        // Photos: like the app after an AI photo analysis, the analysed photos join the meal.
        let photosAttached = 0;
        let photosNote: string | undefined;
        let agentUploads = t.agentUploads;
        let photoFields: Partial<LoggedMealEntry> = {};
        let photoMetasForHistory: ReturnType<typeof mergeMealPhotoStore>['metas'] = [];
        if (attachPhotos && proposal.im?.length) {
          if (checkAgentCall(t, ctx, 'media:write', now.getTime())) {
            photosNote = 'Photos were not attached: this connection has no permission to change meal photos.';
          } else {
            const plan = planPhotoAttach(t, traineeId, proposal.im, resolveMealPhotos(existing));
            photosAttached = plan.attachedPaths.length;
            if (photosAttached > 0) {
              // Same photo store + metas the app's AI route writes, so the meal history can show this event's photos.
              // The history entry itself only keeps the hashes (no image data, no URLs).
              const store = mergeMealPhotoStore(existing?.photoStore, plan.attachedPaths.map((p) => ({ dataUrl: imageViewUrl(p) })));
              photoMetasForHistory = store.metas;
              photoFields = { photoDataUrls: plan.urls, photoDataUrl: plan.urls[0], photoStore: store.photoStore, photoMetas: keepPhotoMetas(existing?.photoMetas, store.metas) };
              const handed = new Set(plan.attachedPaths);
              agentUploads = (t.agentUploads || []).filter((e) => !handed.has(e.path));
            }
            if (plan.skipped > 0) {
              photosNote = plan.full
                ? `A meal holds at most ${MAX_MEAL_PHOTOS} photos: ${plan.skipped} photo(s) were not attached.`
                : `${plan.skipped} photo(s) were no longer available and were not attached.`;
            }
          }
        }

        const lastCorrection = proposal.h?.[proposal.h.length - 1]?.p || '';
        // Recommendations are not a scan of what the user ate: no explanation panel for them.
        const explanation = proposal.sm || proposal.items.some((c) => c.vr || c.k?.some((k) => k.vr))
          ? buildAiScanExplanation(proposal.sm, replace ? nextItems : fresh)
          : undefined;
        // Reasons live in the explanation; the stored items (and every history snapshot of them) do not repeat them.
        const storedItems = stripItemReasons(nextItems);
        const { history } = appendMealHistoryEntry(existing, storedItems, replace
          ? {
              kind: 'ai_adjust', actorId: t.id, actorName: t.name, actorRole: 'trainee', deviceId: AGENT_DEVICE_ID,
              summary: `תוקן דרך סוכן AI (תיקון ארוחה): ${lastCorrection.slice(0, 100)}`,
              // Same field the app records, so a later correction (app or agent) sees this one in its history.
              aiDetail: {
                mode: 'adjust' as const,
                ...(lastCorrection ? { adjustmentPrompt: lastCorrection.slice(0, 200) } : {}),
                ...(proposal.e ? { engine: proposal.e } : {}),
                ...(explanation ? { explanation } : {}),
                ...(photoMetasForHistory.length ? { photos: photoMetasForHistory } : {}),
              },
            }
          : {
              kind: 'ai_analyze', actorId: t.id, actorName: t.name, actorRole: 'trainee', deviceId: AGENT_DEVICE_ID,
              summary: `נוסף דרך סוכן AI (ניתוח ארוחה): ${fresh.map((f) => f.name).join(', ').slice(0, 120)}`,
              aiDetail: {
                mode: proposal.photo ? ('photo' as const) : ('text' as const),
                ...(proposal.pr ? { prompt: proposal.pr.slice(0, 200) } : {}),
                ...(proposal.e ? { engine: proposal.e } : {}),
                ...(explanation ? { explanation } : {}),
                ...(photoMetasForHistory.length ? { photos: photoMetasForHistory } : {}),
              },
            });
        const baseMeal: LoggedMealEntry = { ...(existing ?? { mealSlotId: slotId, items: [], updatedAt: '' }), mealSlotId: slotId, items: storedItems, history, updatedAt: now.toISOString(), ...photoFields };
        const meal = clearedCoach ? acknowledgeCoachEdits(baseMeal) : baseMeal;
        const nextDay: DailyLog = { ...day, meals: { ...(day.meals || {}), [slotId]: meal } };
        return {
          next: { ...t, logs: { ...(t.logs || {}), [date]: nextDay }, ...(agentUploads !== t.agentUploads ? { agentUploads } : {}) },
          result: {
            ok: true, date, meal_slot_id: slotId, added: fresh.map(projectItem), replaced: Boolean(replace),
            photos_attached: photosAttached, ...(photosNote ? { photos_note: photosNote } : {}),
            slot_totals: totalsOf(nextItems), day_consumed: dayTotalsAll(nextDay), replayed: false,
          },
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
      analysis_id: items.length
        ? signProposal({
            tid: t.id, photo: false, items, at: now.getTime(),
            ...(o.title ? { pr: safeText(o.title, 200) } : {}), ...(res.json.engine ? { e: safeText(res.json.engine, 40) } : {}),
          }) ?? undefined
        : undefined,
    };
  });
  return {
    ok: true as const,
    options,
    target: target ?? null,
    engine: safeText(res.json.engine, 40),
    is_fallback: Boolean(res.json.isAiFallback),
    summary: safeText(res.json.appliedContextSummary, 300),
    ...(options.some((o) => o.analysis_id) ? proposalExpiry(now) : {}),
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
