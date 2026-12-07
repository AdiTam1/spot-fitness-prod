import { DEFAULT_TEMPLATES } from '@/data/israeliFoodCatalog';
import { normalizeHhMmTime } from '@/lib/numericInput';
import { generateSecureId, sanitizeNumber, sanitizeText } from '@/lib/serverAuth';
import { DayType, MealTemplateSlot, NutritionTemplate } from '@/types/nutrition';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const SAFE_SLOT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isReservedSystemTemplateId(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return id.trim().toLowerCase().startsWith('__spot_system_');
}

export function isValidTemplateId(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!SAFE_ID_RE.test(trimmed)) return false;
  return !isReservedSystemTemplateId(trimmed);
}

export function isSystemOwnedTemplate(
  tpl: Pick<NutritionTemplate, 'ownerCoachId'> | undefined | null
): boolean {
  if (!tpl) return false;
  return !tpl.ownerCoachId || tpl.ownerCoachId === 'coach-admin';
}

export function sanitizeNutritionTemplate(
  raw: unknown,
  opts?: {
    requireName?: boolean;
    requireValidId?: boolean;
    fallbackId?: string;
    fallbackName?: string;
    forcedOwnerCoachId?: string;
    forceDayType?: DayType;
    fallbackTolerance?: number;
  }
): { ok: true; template: NutritionTemplate } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'מבנה טמפלייט לא תקין' };
  }
  const obj = raw as Record<string, unknown>;
  const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (isReservedSystemTemplateId(rawId)) {
    return { ok: false, error: 'מזהה טמפלייט שמור למערכת אינו מורשה' };
  }
  if (opts?.requireValidId && !isValidTemplateId(rawId)) {
    return { ok: false, error: 'מזהה טמפלייט לא תקין' };
  }
  const resolvedId = isValidTemplateId(rawId)
    ? rawId
    : opts?.fallbackId && isValidTemplateId(opts.fallbackId)
    ? opts.fallbackId
    : generateSecureId('tpl');

  if (!Array.isArray(obj.meals) || obj.meals.length === 0) {
    return { ok: false, error: 'הטמפלייט חייב לכלול לפחות ארוחה אחת' };
  }

  const cleanName = sanitizeText(obj.name, 80);
  if (opts?.requireName && !cleanName) {
    return { ok: false, error: 'נא להזין שם לטמפלייט' };
  }
  const finalName = cleanName || opts?.fallbackName || 'תפריט תזונה';
  const cleanDescription = sanitizeText(obj.description, 240);
  const dayType: DayType =
    opts?.forceDayType ?? (obj.dayType === 'rest' ? 'rest' : 'workout');
  const tolerancePercent = Math.round(
    sanitizeNumber(obj.tolerancePercent, 1, 30, opts?.fallbackTolerance ?? 10)
  );

  const seenSlotIds = new Set<string>();
  const sanitizedMeals: MealTemplateSlot[] = [];
  for (let i = 0; i < Math.min(20, obj.meals.length); i++) {
    const rawMeal = obj.meals[i];
    if (!rawMeal || typeof rawMeal !== 'object') continue;
    const m = rawMeal as Record<string, unknown>;
    const rawSlotId = typeof m.id === 'string' ? m.id.trim() : '';
    let slotId = SAFE_SLOT_ID_RE.test(rawSlotId) ? rawSlotId : `meal-${i + 1}`;
    if (seenSlotIds.has(slotId)) {
      slotId = generateSecureId('meal').slice(0, 48);
    }
    seenSlotIds.add(slotId);

    const slotName = sanitizeText(m.name, 60) || `ארוחה ${sanitizedMeals.length + 1}`;
    const timeHint = normalizeHhMmTime(m.timeHint);
    const tObj =
      m.targets && typeof m.targets === 'object'
        ? (m.targets as Record<string, unknown>)
        : {};
    const calories = Math.round(sanitizeNumber(tObj.calories, 0, 10000, 0));
    const protein = Math.round(sanitizeNumber(tObj.protein, 0, 1000, 0) * 10) / 10;
    const carbs = Math.round(sanitizeNumber(tObj.carbs, 0, 1000, 0) * 10) / 10;
    const fat = Math.round(sanitizeNumber(tObj.fat, 0, 1000, 0) * 10) / 10;

    const rawOpts = Array.isArray(m.recommendedOptions) ? m.recommendedOptions : [];
    const cleanOpts = Array.from(
      new Set(rawOpts.map((x) => sanitizeText(x, 180)).filter(Boolean))
    ).slice(0, 12);

    sanitizedMeals.push({
      id: slotId,
      name: slotName,
      ...(timeHint ? { timeHint } : {}),
      targets: { calories, protein, carbs, fat },
      ...(cleanOpts.length > 0 ? { recommendedOptions: cleanOpts } : {}),
    });
  }

  if (sanitizedMeals.length === 0) {
    return { ok: false, error: 'הטמפלייט חייב לכלול לפחות ארוחה תקינה אחת' };
  }

  const rawOwner =
    typeof obj.ownerCoachId === 'string' && obj.ownerCoachId.trim()
      ? sanitizeText(obj.ownerCoachId, 80)
      : undefined;
  const ownerCoachId = opts?.forcedOwnerCoachId || rawOwner;

  const rawSourceTplId =
    typeof obj.sourceTemplateId === 'string' && isValidTemplateId(obj.sourceTemplateId)
      ? obj.sourceTemplateId.trim()
      : undefined;
  const customizedAfterAssign =
    typeof obj.customizedAfterAssign === 'boolean'
      ? obj.customizedAfterAssign
      : undefined;

  return {
    ok: true,
    template: {
      id: resolvedId,
      name: finalName,
      description: cleanDescription,
      dayType,
      tolerancePercent,
      ...(ownerCoachId ? { ownerCoachId } : {}),
      ...(rawSourceTplId ? { sourceTemplateId: rawSourceTplId } : {}),
      ...(customizedAfterAssign !== undefined ? { customizedAfterAssign } : {}),
      meals: sanitizedMeals,
    },
  };
}

/**
 * Selects a deterministic system-owned workout template for self-registered trainees.
 * Never returns another coach's personal template regardless of Postgres row order.
 */
export function resolveDefaultTemplateForNewTrainee(
  templates: NutritionTemplate[]
): NutritionTemplate {
  const systemTemplates = (templates || []).filter(
    (t) =>
      t &&
      isSystemOwnedTemplate(t) &&
      !isReservedSystemTemplateId(t.id) &&
      Array.isArray(t.meals) &&
      t.meals.length > 0
  );
  if (systemTemplates.length === 0) {
    return DEFAULT_TEMPLATES[0];
  }
  const preferredDefault = systemTemplates.find(
    (t) => t.id === DEFAULT_TEMPLATES[0].id
  );
  if (preferredDefault) return preferredDefault;

  const sortedSystem = [...systemTemplates].sort((a, b) =>
    a.id.localeCompare(b.id)
  );
  return (
    sortedSystem.find((t) => t.dayType === 'workout') || sortedSystem[0]
  );
}
