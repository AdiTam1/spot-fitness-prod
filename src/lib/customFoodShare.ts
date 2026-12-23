/**
 * Rules for copying a personal product to a wider audience (coach's trainees, or everyone).
 * Pure: shared by /api/food/custom and its tests.
 */
import { barcodesEqual } from '@/lib/barcode';
import { assessMacroIntegrity, type IntegrityIssue } from '@/lib/catalogIntegrity';
import type { CustomFoodItem, CustomFoodScope } from '@/types/nutrition';

export type CapInsertResult<T> = { ok: true; list: T[] } | { ok: false; cap: number };

/**
 * Adds a NEW item at the head of a capped list. Never drops an existing item to make room: a full list is
 * refused (the old code sliced the tail, so the oldest product silently disappeared for everyone).
 */
export function insertWithinCap<T>(list: T[], item: T, cap: number): CapInsertResult<T> {
  if (list.length >= cap) return { ok: false, cap };
  return { ok: true, list: [item, ...list] };
}

export function capReachedMessage(cap: number, kind: 'trainee' | 'coach' | 'global'): string {
  const who =
    kind === 'global' ? 'המוצרים המשותפים לכולם' : kind === 'coach' ? 'המוצרים שלך' : 'המוצרים האישיים';
  return `הגעת למגבלה של ${cap} ${who}. מחק מוצר שאינו בשימוש ונסה שוב — שום מוצר קיים לא נמחק.`;
}

const norm = (s: string | undefined) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Index of the shared item that `source` duplicates: same id, then same barcode, then same name with the same
 * calories. -1 when it is new. Barcode comes before the name: a corrected copy (other calories) of a product
 * already shared must update that product, not add a second one.
 */
export function findShareDuplicateIndex(list: CustomFoodItem[], source: CustomFoodItem): number {
  const byId = list.findIndex((c) => c.id === source.id);
  if (byId >= 0) return byId;
  if (source.barcode) {
    const byBarcode = list.findIndex((c) => Boolean(c.barcode) && barcodesEqual(c.barcode, source.barcode));
    if (byBarcode >= 0) return byBarcode;
  }
  return list.findIndex(
    (c) => norm(c.name) === norm(source.name) && c.per100g.calories === source.per100g.calories
  );
}

const ISSUE_HE: Record<IntegrityIssue, string> = {
  invalid_range: 'ערך מחוץ לטווח האפשרי ל-100 גרם (מעל 100 גרם של מרכיב או מעל 950 קק״ל)',
  macro_sum_over_115: 'סכום חלבון+פחמימה+שומן גבוה מ-115 ל-100 גרם',
  energy_mismatch: 'הקלוריות לא מתאימות לחלבון/פחמימה/שומן (4/4/9)',
};

/**
 * Values shared to everyone feed every user's search and AI meal analysis, so they must pass the same
 * plausibility checks as catalog rows. Returns the problems in Hebrew (empty = OK).
 */
export function shareIntegrityProblems(item: Pick<CustomFoodItem, 'per100g' | 'name' | 'category'>): string[] {
  const res = assessMacroIntegrity(item.per100g, item.name, item.category || '');
  const allZero = [item.per100g.calories, item.per100g.protein, item.per100g.carbs, item.per100g.fat].every(
    (n) => Number(n) === 0
  );
  const problems = res.issues.map((i) => ISSUE_HE[i]);
  if (allZero) problems.push('כל הערכים התזונתיים הם 0');
  return problems;
}

/**
 * The copy that goes to the wider audience. The source (the trainee's own product) is never changed.
 * The image is NOT copied unless the admin explicitly chose to include it after seeing it.
 */
export function buildSharedCopy(
  source: CustomFoodItem,
  opts: {
    id: string;
    scope: Extract<CustomFoodScope, 'global' | 'coach-trainees'>;
    ownerId: string;
    ownerRole: CustomFoodItem['ownerRole'];
    ownerName: string;
    includeImage: boolean;
    nowIso: string;
  }
): CustomFoodItem {
  const { imageDataUrl, ...rest } = source;
  return {
    ...rest,
    ...(opts.includeImage && imageDataUrl ? { imageDataUrl } : {}),
    id: opts.id,
    scope: opts.scope,
    ownerId: opts.ownerId,
    ownerRole: opts.ownerRole,
    ownerName: opts.ownerName,
    traineeId: undefined,
    updatedAt: opts.nowIso,
  };
}
