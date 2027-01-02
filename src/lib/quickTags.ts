/**
 * The quick tags of the meal AI (oil, sauce, preparation, source, ...): the built-in ones, how the user's, group and
 * system tags join them, and how picked tags become AiContextParams. Pure: the app's panel and the MCP tools share it,
 * so a tag means the same to the AI from both.
 */
import type {
  AiChipQuantityEntry,
  AiContextParams,
  QuickChipCategory,
  QuickChipDropdownKind,
  QuickContextChip,
} from '@/types/nutrition';

/**
 * תגיות ברירת מחדל מאוחדות ומסודרות לפי השפעה קלורית יורדת
 * (שמן/טיגון -> אפייה/גריל -> רטבים עשירים -> תיבול יבש -> מקור -> הכנה -> שתייה).
 */
export const BUILTIN_PRIORITY_CHIPS: Array<{
  label: string;
  category: QuickChipCategory;
  priorityOrder: number;
  dropdownKind?: QuickChipDropdownKind;
}> = [
  { label: 'ללא שמן בכלל', category: 'oil', priorityOrder: 10 },
  { label: 'מטוגן', category: 'oil', priorityOrder: 20 },
  { label: 'עם שמן', category: 'oil', priorityOrder: 30, dropdownKind: 'oil' },
  { label: 'אפוי / גריל', category: 'prep', priorityOrder: 40 },
  { label: 'עם רוטב', category: 'sauce', priorityOrder: 50, dropdownKind: 'sauce' },
  { label: 'רוטב מתבלינים בלבד', category: 'sauce', priorityOrder: 60 },
  { label: 'מסעדה', category: 'source', priorityOrder: 70 },
  { label: 'הכנה ביתית', category: 'source', priorityOrder: 80 },
  { label: 'מבושל', category: 'prep', priorityOrder: 90 },
  { label: 'ללא שתייה', category: 'drink', priorityOrder: 100 },
];

export const BUILTIN_PRIORITY_BY_LABEL = new Map(
  BUILTIN_PRIORITY_CHIPS.map((b) => [b.label, b])
);

export function inferDropdownKind(chip: QuickContextChip): QuickChipDropdownKind | undefined {
  if (chip.dropdownKind) return chip.dropdownKind;
  if (BUILTIN_PRIORITY_BY_LABEL.get(chip.label)?.dropdownKind) {
    return BUILTIN_PRIORITY_BY_LABEL.get(chip.label)!.dropdownKind;
  }
  if (/עם שמן|תוספת שמן|רוטב/i.test(chip.label) && !/ללא|בלי|מתבלינים/.test(chip.label)) {
    return chip.category === 'sauce' ? 'sauce' : 'oil';
  }
  return undefined;
}

export function formatQtyBadge(qty?: AiChipQuantityEntry): string | null {
  if (!qty || !Number.isFinite(qty.amount) || qty.amount <= 0) return null;
  const unitLabel =
    qty.unit === 'tbsp'
      ? qty.amount === 1
        ? 'כף'
        : 'כפות'
      : qty.unit === 'tsp'
      ? qty.amount === 1
        ? 'כפית'
        : 'כפיות'
      : qty.unit === 'ml'
      ? 'מ״ל'
      : 'ג׳';
  return `${qty.amount} ${unitLabel}`;
}

export function rebuildContextFields(
  base: AiContextParams,
  nextLabels: string[],
  nextQuantities: Record<string, AiChipQuantityEntry>,
  chipLookup: Map<string, QuickContextChip>
): AiContextParams {
  const prepParts: string[] = [];
  const sauceParts: string[] = [];
  const portionParts: string[] = [];
  const drinkParts: string[] = [];
  let mealSource: AiContextParams['mealSource'] = '';

  for (const label of nextLabels) {
    const chip = chipLookup.get(label);
    const cat = chip?.category || BUILTIN_PRIORITY_BY_LABEL.get(label)?.category || 'prep';
    const qtyText = formatQtyBadge(nextQuantities[label]);
    const labelWithQty = qtyText ? `${label} (${qtyText})` : label;

    if (cat === 'sauce') {
      sauceParts.push(labelWithQty);
    } else if (cat === 'prep' || cat === 'oil') {
      prepParts.push(labelWithQty);
    } else if (cat === 'portion') {
      portionParts.push(labelWithQty);
    } else if (cat === 'drink') {
      drinkParts.push(labelWithQty);
    } else if (cat === 'source') {
      if (label.includes('מסעדה')) mealSource = 'restaurant';
      else if (label.includes('בית')) mealSource = 'home';
      else if (label.includes('ארוז')) mealSource = 'packaged';
    }
  }

  return {
    ...base,
    activeChipLabels: nextLabels,
    chipQuantities: nextQuantities,
    saucesAndOils: sauceParts.length > 0 ? sauceParts.join(', ') : undefined,
    prepState: prepParts.length > 0 ? prepParts.join(', ') : undefined,
    drinksAndSides: drinkParts.length > 0 ? drinkParts.join(', ') : undefined,
    ...(portionParts.length > 0 ? { portionOrGrams: portionParts.join(', ') } : {}),
    mealSource,
  };
}

export type MergedQuickChip = QuickContextChip & { originBadge?: string; sortOrder: number };

/** Every tag this user has, by calorie impact. The first one with a label wins: built-in, own, group, system. */
export function mergeQuickChips(
  recentContextChips: QuickContextChip[],
  groupQuickChips: QuickContextChip[],
  globalQuickChips: QuickContextChip[]
): MergedQuickChip[] {
  const seenLabels = new Set<string>();
  const combined: MergedQuickChip[] = [];

  const pushIfNew = (
    c: QuickContextChip,
    originBadge: string | undefined,
    fallbackOrder: number
  ) => {
    if (seenLabels.has(c.label)) return;
    seenLabels.add(c.label);
    const builtin = BUILTIN_PRIORITY_BY_LABEL.get(c.label);
    const catWeight =
      c.category === 'oil'
        ? 25
        : c.category === 'sauce'
        ? 55
        : c.category === 'prep'
        ? 45
        : c.category === 'source'
        ? 75
        : 95;
    combined.push({
      ...c,
      originBadge,
      dropdownKind: c.dropdownKind || builtin?.dropdownKind,
      sortOrder: c.priorityOrder ?? builtin?.priorityOrder ?? catWeight + fallbackOrder * 0.01,
    });
  };

  // עדיפות לתגים מובנים בסדר הקלורי, ותגים אישיים/קבוצה/מאמן מצטרפים מיד לפי קטגוריה
  BUILTIN_PRIORITY_CHIPS.forEach((b, idx) => {
    pushIfNew(
      {
        id: `builtin-${idx}`,
        label: b.label,
        category: b.category,
        scope: 'global',
        priorityOrder: b.priorityOrder,
        dropdownKind: b.dropdownKind,
      },
      undefined,
      b.priorityOrder
    );
  });

  const sortedUser = [...recentContextChips].sort((a, b) =>
    (b.lastUsedAt || '').localeCompare(a.lastUsedAt || '')
  );
  sortedUser.forEach((c, idx) => {
    const badge = c.scope === 'coach' ? 'מאמן' : 'שלי';
    pushIfNew(c, badge, idx + 1);
  });
  groupQuickChips.forEach((c, idx) => pushIfNew(c, 'קבוצה', idx + 10));
  globalQuickChips.forEach((c, idx) => pushIfNew(c, 'מערכת', idx + 20));

  return combined.sort((a, b) => a.sortOrder - b.sortOrder);
}

/** "No oil" together with oil or frying: the AI takes the stricter one (counts oil). */
export const hasOilConflict = (labels: string[]): boolean =>
  labels.some((l) => /ללא שמן בכלל|רוטב מתבלינים בלבד/i.test(l)) && labels.some((l) => /עם שמן|מטוגן|בטיגון/i.test(l));
