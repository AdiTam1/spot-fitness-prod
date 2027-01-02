import type {
  CatalogValueRef,
  InediblePartBasis,
  LoggedFoodItem,
  MacroTargets,
  PrepAlternative,
  VariantAlternative,
} from '@/types/nutrition';

/**
 * Serving-state (raw / cooked / baked / fried) support: the model may answer with the state it believes the item
 * is in plus the same portion in the other state, and the UI swaps between them with one tap.
 * Pure helpers, safe for both client and server.
 */

const MIN_RATIO = 0.1;
const MAX_RATIO = 10;

function plausibleMacros(m: MacroTargets): boolean {
  const { calories, protein, carbs, fat } = m;
  if (![calories, protein, carbs, fat].every((x) => Number.isFinite(x) && x >= 0)) return false;
  if (calories > 950 || protein > 100 || carbs > 100 || fat > 100) return false;
  if (protein + carbs + fat > 115) return false;
  const energy = 4 * protein + 4 * carbs + 9 * fat;
  if (calories <= 15) return true;
  // Same tolerance idea as catalogIntegrity: labels may be well below 4/4/9, but not far above.
  return calories >= energy * 0.55 && calories <= energy * 1.35 + 10;
}

export interface PrepFieldDeps {
  sanitizeText: (v: unknown, max: number) => string;
  sanitizeNumber: (v: unknown, min: number, max: number, fallback: number) => number;
}

/** Reads `prepState` / `prepAlternative` from untrusted object (model answer or client payload). */
export function parsePrepFields(
  obj: Record<string, unknown>,
  deps: PrepFieldDeps
): { prepState?: string; prepAlternative?: PrepAlternative } {
  const prepState = deps.sanitizeText(obj.prepState, 24) || undefined;
  const rawAlt = obj.prepAlternative as Record<string, unknown> | undefined;
  if (!prepState || !rawAlt || typeof rawAlt !== 'object') return prepState ? { prepState } : {};
  const stateLabel = deps.sanitizeText(rawAlt.stateLabel, 24);
  const p = rawAlt.per100g as Record<string, unknown> | undefined;
  if (!stateLabel || stateLabel === prepState || !p || typeof p !== 'object') return { prepState };
  const per100g: MacroTargets = {
    calories: Math.round(deps.sanitizeNumber(p.calories, 0, 950, NaN)),
    protein: Math.round(deps.sanitizeNumber(p.protein, 0, 100, NaN) * 10) / 10,
    carbs: Math.round(deps.sanitizeNumber(p.carbs, 0, 100, NaN) * 10) / 10,
    fat: Math.round(deps.sanitizeNumber(p.fat, 0, 100, NaN) * 10) / 10,
  };
  const ratio = Number(rawAlt.gramsRatio);
  if (!plausibleMacros(per100g) || !Number.isFinite(ratio) || ratio < MIN_RATIO || ratio > MAX_RATIO) {
    return { prepState };
  }
  return {
    prepState,
    prepAlternative: { stateLabel, per100g, gramsRatio: Math.round(ratio * 1000) / 1000 },
  };
}

export function hasPrepAlternative(item: LoggedFoodItem): item is LoggedFoodItem & {
  prepState: string;
  prepAlternative: PrepAlternative;
} {
  return Boolean(item.prepState && item.prepAlternative);
}

/**
 * Switches the item to its other serving state: grams and per100g come from the alternative, macros are
 * recomputed, and the previous state becomes the new alternative (so the same button swaps back).
 */
export function swapPrepState(item: LoggedFoodItem): LoggedFoodItem {
  if (!hasPrepAlternative(item) || !item.per100g) return item;
  const alt = item.prepAlternative;
  const grams = Math.max(0.5, Math.round(item.grams * alt.gramsRatio * 10) / 10);
  const per = alt.per100g;
  const f = grams / 100;
  const prevPer100g = item.per100g;
  return {
    ...item,
    grams,
    unitLabel: `${grams % 1 === 0 ? Math.round(grams) : grams} גרם`,
    per100g: per,
    macros: {
      calories: Math.round(per.calories * f),
      protein: Math.round(per.protein * f * 10) / 10,
      carbs: Math.round(per.carbs * f * 10) / 10,
      fat: Math.round(per.fat * f * 10) / 10,
    },
    prepState: alt.stateLabel,
    prepAlternative: {
      stateLabel: item.prepState,
      per100g: prevPer100g,
      gramsRatio: Math.round((1 / alt.gramsRatio) * 1000) / 1000,
    },
    // The other composition (e.g. skinless) moves to the new serving state the same way the item did.
    ...(item.variantAlternative
      ? { variantAlternative: { ...item.variantAlternative, per100g: transferPer100g(item.variantAlternative.per100g, prevPer100g, per) } }
      : {}),
    ...(item.catalogRef ? { catalogRef: transferCatalogRef(item.catalogRef, prevPer100g, per) } : {}),
  };
}

function transferCatalogRef(ref: CatalogValueRef, from: MacroTargets, to: MacroTargets): CatalogValueRef {
  return { ...ref, otherPer100g: transferPer100g(ref.otherPer100g, from, to) };
}

/**
 * Moves `target` the way `from` became `to`, per macro: by ratio when `from` has the macro, else by the difference
 * (0 g carbs in chicken has no ratio). Used to keep the prep and variant alternatives on the item's current basis.
 */
export function transferPer100g(target: MacroTargets, from: MacroTargets, to: MacroTargets): MacroTargets {
  const one = (k: keyof MacroTargets, cap: number, digits: number) => {
    const f = Number(from[k]) || 0;
    const t = Number(to[k]) || 0;
    const v = Number(target[k]) || 0;
    const next = f > 0 ? (v * t) / f : v + (t - f);
    const p = 10 ** digits;
    return Math.min(cap, Math.max(0, Math.round(next * p) / p));
  };
  return { calories: one('calories', 950, 0), protein: one('protein', 100, 1), carbs: one('carbs', 100, 1), fat: one('fat', 100, 1) };
}

// ---------------------------------------------------------------------------------------------------------------
// Inedible part included in the reported weight (bones, peel, pit, shell)
// ---------------------------------------------------------------------------------------------------------------

const MIN_EDIBLE_FRACTION = 0.15;
const MAX_EDIBLE_FRACTION = 0.95;

/** Reads `inedible` from an untrusted object (model answer or client payload). */
export function parseInedibleField(
  obj: Record<string, unknown>,
  deps: PrepFieldDeps
): { inedible?: InediblePartBasis } {
  const raw = obj.inedible as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return {};
  const part = deps.sanitizeText(raw.part, 16).replace(/^(?:עם|בלי|ללא)\s+/, '').trim();
  const fraction = Number(raw.edibleFraction);
  if (!part || !Number.isFinite(fraction) || fraction < MIN_EDIBLE_FRACTION || fraction > MAX_EDIBLE_FRACTION) return {};
  return { inedible: { part, edibleFraction: Math.round(fraction * 100) / 100, included: raw.included === true } };
}

export function hasInedibleToggle(item: LoggedFoodItem): item is LoggedFoodItem & { inedible: InediblePartBasis } {
  return Boolean(item.inedible && item.per100g && !(item.components && item.components.length > 0));
}

export function inedibleLabel(basis: InediblePartBasis, included = basis.included): string {
  return `${included ? 'עם' : 'בלי'} ${basis.part}`;
}

function scalePer100g(per: MacroTargets, factor: number): MacroTargets {
  return {
    calories: Math.min(950, Math.round(per.calories * factor)),
    protein: Math.min(100, Math.round(per.protein * factor * 10) / 10),
    carbs: Math.min(100, Math.round(per.carbs * factor * 10) / 10),
    fat: Math.min(100, Math.round(per.fat * factor * 10) / 10),
  };
}

export function macrosFor(per: MacroTargets, grams: number): MacroTargets {
  const f = grams / 100;
  return {
    calories: Math.round(per.calories * f),
    protein: Math.round(per.protein * f * 10) / 10,
    carbs: Math.round(per.carbs * f * 10) / 10,
    fat: Math.round(per.fat * f * 10) / 10,
  };
}

/** Rescales per100g (and the prep alternative, which shares the same weight basis) by `factor`, grams unchanged. */
function rescaleBasis(item: LoggedFoodItem, factor: number, included: boolean): LoggedFoodItem {
  if (!item.per100g || !item.inedible) return item;
  const per100g = scalePer100g(item.per100g, factor);
  return {
    ...item,
    per100g,
    macros: macrosFor(per100g, item.grams),
    ...(item.prepAlternative
      ? { prepAlternative: { ...item.prepAlternative, per100g: scalePer100g(item.prepAlternative.per100g, factor) } }
      : {}),
    ...(item.variantAlternative
      ? { variantAlternative: { ...item.variantAlternative, per100g: scalePer100g(item.variantAlternative.per100g, factor) } }
      : {}),
    ...(item.catalogRef
      ? { catalogRef: { ...item.catalogRef, otherPer100g: scalePer100g(item.catalogRef.otherPer100g, factor) } }
      : {}),
    inedible: { ...item.inedible, included },
  };
}

/** One tap: the same reported grams counted with / without the inedible part. */
export function toggleInedible(item: LoggedFoodItem): LoggedFoodItem {
  if (!hasInedibleToggle(item)) return item;
  const f = item.inedible.edibleFraction;
  return item.inedible.included ? rescaleBasis(item, 1 / f, false) : rescaleBasis(item, f, true);
}

/**
 * Server, after grounding: the model (and grounding) give per100g for the EDIBLE part; when the chosen state is
 * "weighed with the inedible part", scale it to the weight as weighed. Drops the toggle when the user gave no grams
 * (an estimated weight is already the edible weight) and from dish parents. Recurses into components.
 */
export function finalizeInedibleBasis(item: LoggedFoodItem, userGaveMealGrams: boolean): LoggedFoodItem {
  if (item.components && item.components.length > 0) {
    const { inedible: _drop, ...rest } = item;
    return { ...rest, components: item.components.map((c) => finalizeInedibleBasis(c, userGaveMealGrams)) };
  }
  if (!item.inedible) return item;
  const reported = item.inputConfidence === 'reported' || userGaveMealGrams;
  if (!reported || !item.per100g) {
    const { inedible: _drop, ...rest } = item;
    return rest;
  }
  return item.inedible.included ? rescaleBasis(item, item.inedible.edibleFraction, true) : item;
}

/** Inverse of finalize for prompts: show the model edible per100g so an echoed item is not scaled twice. */
export function toEdibleBasisForPrompt(item: LoggedFoodItem): LoggedFoodItem {
  if (item.components && item.components.length > 0) {
    return { ...item, components: item.components.map(toEdibleBasisForPrompt) };
  }
  if (!item.inedible?.included || !item.per100g) return item;
  return rescaleBasis(item, 1 / item.inedible.edibleFraction, true);
}

// ---------------------------------------------------------------------------------------------------------------
// Composition variant (with skin / skinless, drained / in oil, fat trimmed)
// ---------------------------------------------------------------------------------------------------------------

/** Reads `variantAlternative` from an untrusted object (model answer or client payload). */
export function parseVariantField(
  obj: Record<string, unknown>,
  deps: PrepFieldDeps
): { variantAlternative?: VariantAlternative } {
  const raw = obj.variantAlternative as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return {};
  const currentLabel = deps.sanitizeText(raw.currentLabel, 20);
  const otherLabel = deps.sanitizeText(raw.otherLabel, 20);
  const p = raw.per100g as Record<string, unknown> | undefined;
  if (!currentLabel || !otherLabel || currentLabel === otherLabel || !p || typeof p !== 'object') return {};
  const per100g: MacroTargets = {
    calories: Math.round(deps.sanitizeNumber(p.calories, 0, 950, NaN)),
    protein: Math.round(deps.sanitizeNumber(p.protein, 0, 100, NaN) * 10) / 10,
    carbs: Math.round(deps.sanitizeNumber(p.carbs, 0, 100, NaN) * 10) / 10,
    fat: Math.round(deps.sanitizeNumber(p.fat, 0, 100, NaN) * 10) / 10,
  };
  if (!plausibleMacros(per100g)) return {};
  return { variantAlternative: { currentLabel, otherLabel, per100g } };
}

export function hasVariantAlternative(item: LoggedFoodItem): item is LoggedFoodItem & { variantAlternative: VariantAlternative } {
  return Boolean(item.variantAlternative && item.per100g && !(item.components && item.components.length > 0));
}

/** Swaps to the other composition on the same grams; the prep alternative follows, the old values become the alternative. */
export function swapVariant(item: LoggedFoodItem): LoggedFoodItem {
  if (!hasVariantAlternative(item) || !item.per100g) return item;
  const v = item.variantAlternative;
  const prev = item.per100g;
  const per100g = v.per100g;
  return {
    ...item,
    per100g,
    macros: macrosFor(per100g, item.grams),
    ...(item.prepAlternative
      ? { prepAlternative: { ...item.prepAlternative, per100g: transferPer100g(item.prepAlternative.per100g, prev, per100g) } }
      : {}),
    variantAlternative: { currentLabel: v.otherLabel, otherLabel: v.currentLabel, per100g: prev },
    ...(item.catalogRef ? { catalogRef: transferCatalogRef(item.catalogRef, prev, per100g) } : {}),
  };
}

/** Short text for the faint side of a pill: "עם עור" vs "בלי עור" shows just "בלי". */
export function shortOtherLabel(current: string, other: string): string {
  const [c0, ...cRest] = current.trim().split(/\s+/);
  const [o0, ...oRest] = other.trim().split(/\s+/);
  const negations = ['עם', 'בלי', 'ללא', 'כולל'];
  if (cRest.length > 0 && cRest.join(' ') === oRest.join(' ') && negations.includes(c0) && negations.includes(o0)) return o0;
  return other;
}

/** The states the item is counted in, for read-only views (coach dashboard): "מבושל · עם עצמות · בלי עור". */
export function itemStateSummary(item: LoggedFoodItem): string {
  const parts: string[] = [];
  if (item.prepState) parts.push(item.prepState);
  if (item.inedible) parts.push(inedibleLabel(item.inedible));
  if (item.variantAlternative) parts.push(item.variantAlternative.currentLabel);
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------------------------------------------
// AI values vs a generic catalog match ("הערכת AI" <-> "AI ומאגר")
// ---------------------------------------------------------------------------------------------------------------

function parseMacros(p: unknown, deps: PrepFieldDeps): MacroTargets | null {
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  const m: MacroTargets = {
    calories: Math.round(deps.sanitizeNumber(o.calories, 0, 950, NaN)),
    protein: Math.round(deps.sanitizeNumber(o.protein, 0, 100, NaN) * 10) / 10,
    carbs: Math.round(deps.sanitizeNumber(o.carbs, 0, 100, NaN) * 10) / 10,
    fat: Math.round(deps.sanitizeNumber(o.fat, 0, 100, NaN) * 10) / 10,
  };
  return plausibleMacros(m) ? m : null;
}

/** Reads `catalogRef` from an untrusted object (client payload / stored item). */
export function parseCatalogRefField(obj: Record<string, unknown>, deps: PrepFieldDeps): { catalogRef?: CatalogValueRef } {
  const raw = obj.catalogRef as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return {};
  const id = deps.sanitizeText(raw.id, 80);
  const name = deps.sanitizeText(raw.name, 60);
  const otherPer100g = parseMacros(raw.otherPer100g, deps);
  if (!id || !name || !otherPer100g) return {};
  return { catalogRef: { id, name, otherPer100g, applied: raw.applied === true } };
}

export function hasCatalogToggle(item: LoggedFoodItem): item is LoggedFoodItem & { catalogRef: CatalogValueRef } {
  return Boolean(item.catalogRef && item.per100g && !(item.components && item.components.length > 0));
}

/** One tap on the badge: AI values <-> the catalog row's, same grams; the other alternatives follow. */
export function swapCatalogValues(item: LoggedFoodItem): LoggedFoodItem {
  if (!hasCatalogToggle(item) || !item.per100g) return item;
  const ref = item.catalogRef;
  const prev = item.per100g;
  const applied = !ref.applied;
  const per100g = ref.otherPer100g;
  const { matchedCatalogId: _m, ...rest } = item;
  return {
    ...rest,
    per100g,
    macros: macrosFor(per100g, item.grams),
    ...(applied ? { matchedCatalogId: ref.id } : {}),
    ...(item.prepAlternative
      ? { prepAlternative: { ...item.prepAlternative, per100g: transferPer100g(item.prepAlternative.per100g, prev, per100g) } }
      : {}),
    ...(item.variantAlternative
      ? { variantAlternative: { ...item.variantAlternative, per100g: transferPer100g(item.variantAlternative.per100g, prev, per100g) } }
      : {}),
    catalogRef: { ...ref, otherPer100g: prev, applied },
  };
}

/** Both value sets of an item with a catalog alternative, for the (i) panel. */
export function catalogValueSets(item: LoggedFoodItem): { catalog: MacroTargets; ai: MacroTargets } | null {
  if (!item.catalogRef || !item.per100g) return null;
  return item.catalogRef.applied
    ? { catalog: item.per100g, ai: item.catalogRef.otherPer100g }
    : { catalog: item.catalogRef.otherPer100g, ai: item.per100g };
}

/** Badge text: what the values are based on. */
export function aiValuesLabel(item: LoggedFoodItem): string {
  return item.catalogRef?.applied ? 'AI ומאגר' : 'הערכת AI';
}
