/**
 * The versions of an item the app switches with one tap (CompositeDishRow): raw / cooked, with / without skin, weighed
 * with / without bones, AI / catalog values. Agents see the other version with its numbers and switch by name.
 */
import {
  hasCatalogToggle,
  hasInedibleToggle,
  hasPrepAlternative,
  hasVariantAlternative,
  inedibleLabel,
  macrosFor,
  swapCatalogValues,
  swapPrepState,
  swapVariant,
  toggleInedible,
} from '@/lib/prepState';
import type { LoggedFoodItem } from '@/types/nutrition';

export const VERSION_KINDS = ['prep_state', 'variant', 'weighed_with', 'catalog_values'] as const;
export type VersionKind = (typeof VERSION_KINDS)[number];

const RULES: Record<VersionKind, { has: (it: LoggedFoodItem) => boolean; swap: (it: LoggedFoodItem) => LoggedFoodItem; label: (it: LoggedFoodItem) => string }> = {
  prep_state: { has: hasPrepAlternative, swap: swapPrepState, label: (it) => it.prepState || '' },
  variant: { has: hasVariantAlternative, swap: swapVariant, label: (it) => it.variantAlternative?.currentLabel || '' },
  weighed_with: { has: hasInedibleToggle, swap: toggleInedible, label: (it) => (it.inedible ? inedibleLabel(it.inedible) : '') },
  catalog_values: { has: hasCatalogToggle, swap: swapCatalogValues, label: (it) => (it.catalogRef?.applied ? `מאגר: ${it.catalogRef.name}` : 'הערכת AI') },
};

/**
 * null = the item has no other version of this kind. Raw / cooked also moves the grams (200 g cooked = 80 g dry: the same
 * portion); `grams` is the weight in the NEW version, for "the 200 g I weighed were dry".
 */
export function switchVersion(it: LoggedFoodItem, kind: VersionKind, grams?: number): LoggedFoodItem | null {
  const rule = RULES[kind];
  const next = rule && it.per100g && rule.has(it) ? rule.swap(it) : null;
  if (!next || grams === undefined || !next.per100g) return next;
  const g = Math.round(grams * 10) / 10;
  return { ...next, grams: g, quantity: next.unitLabel === 'גרם' ? g : 1, unitLabel: next.unitLabel === 'גרם' ? 'גרם' : `${g} גרם`, macros: macrosFor(next.per100g, g) };
}

export interface OtherVersion { switch: VersionKind; now: string; other: string; grams: number; calories: number }

export function otherVersions(it: LoggedFoodItem): OtherVersion[] {
  return VERSION_KINDS.flatMap((kind) => {
    const other = switchVersion(it, kind);
    if (!other) return [];
    return [{ switch: kind, now: RULES[kind].label(it), other: RULES[kind].label(other), grams: other.grams, calories: other.macros.calories }];
  });
}
