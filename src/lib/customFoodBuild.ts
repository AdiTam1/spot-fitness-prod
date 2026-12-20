/** Validation/building of a custom food item. Shared by /api/food/custom and the MCP tools. */
import { extractMediaPathFromUrl } from '@/lib/mediaServer';
import { generateSecureId, sanitizeNumber, sanitizeText } from '@/lib/serverAuth';
import { computePer100gFromServing } from '@/lib/customFoods';
import { MAX_UNIT_GRAMS } from '@/lib/itemLimits';
import { isOwnMediaViewUrl } from '@/lib/traineeMealGuard';
import type { CustomFoodFixSource, CustomFoodItem, CustomFoodScope, FoodUnit, MacroTargets } from '@/types/nutrition';

function sanitizeUnitsList(
  rawUnits: unknown,
  defaultServingLabel?: string,
  defaultServingGrams?: number
): FoodUnit[] {
  const result: FoodUnit[] = [];
  const seen = new Set<string>();

  const pushUnit = (labelRaw: string, gramsRaw: number) => {
    const label = sanitizeText(labelRaw, 70);
    const grams = Math.round(sanitizeNumber(gramsRaw, 1, MAX_UNIT_GRAMS, 0));
    if (!label || grams <= 0) return;
    const key = `${label.toLowerCase()}:${grams}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ label, grams });
  };

  if (defaultServingLabel && defaultServingGrams && defaultServingGrams > 0) {
    const cleanLbl = sanitizeText(defaultServingLabel, 50);
    const roundedG = Math.round(sanitizeNumber(defaultServingGrams, 1, MAX_UNIT_GRAMS, 100));
    const displayLabel = cleanLbl.includes('גרם')
      ? cleanLbl
      : `${cleanLbl} (${roundedG} גרם)`;
    pushUnit(displayLabel, roundedG);
  }

  if (Array.isArray(rawUnits)) {
    for (const u of rawUnits.slice(0, 8)) {
      if (!u || typeof u !== 'object') continue;
      const obj = u as { label?: unknown; grams?: unknown };
      pushUnit(String(obj.label || ''), Number(obj.grams));
    }
  }

  pushUnit('100 גרם', 100);
  return result.slice(0, 8);
}

/**
 * The catalog/AI product a "fix values" copy corrects. Only accepted on creation; an edit keeps the original
 * link (the client cannot re-point a fix to another row). Returns undefined for anything malformed.
 */
export function sanitizeFixSource(raw: unknown, nowIso: string): CustomFoodFixSource | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const catalogId = sanitizeText(obj.catalogId, 120);
  const name = sanitizeText(obj.name, 140);
  const m = (obj.per100g && typeof obj.per100g === 'object' ? obj.per100g : null) as Record<string, unknown> | null;
  if (!catalogId || !name || !m) return undefined;
  // Personal products are edited in place, never "fixed" by a copy. (gcfood- ids are allowed: legacy global
  // products migrated to the catalog keep their id and can be corrected like any catalog row.)
  if (/^cfood/.test(catalogId)) return undefined;
  const per100g: MacroTargets = {
    calories: Math.round(sanitizeNumber(m.calories, 0, 950, 0)),
    protein: Math.round(sanitizeNumber(m.protein, 0, 100, 0) * 100) / 100,
    carbs: Math.round(sanitizeNumber(m.carbs, 0, 100, 0) * 100) / 100,
    fat: Math.round(sanitizeNumber(m.fat, 0, 100, 0) * 100) / 100,
  };
  const brand = sanitizeText(obj.brand, 70);
  const rawBarcode = typeof obj.barcode === 'string' ? obj.barcode.replace(/[^0-9]/g, '').slice(0, 20) : '';
  const sourceSiteId = sanitizeText(obj.sourceSiteId, 40);
  const sourceSiteName = sanitizeText(obj.sourceSiteName, 80);
  return {
    catalogId,
    name,
    ...(brand ? { brand } : {}),
    ...(rawBarcode.length >= 6 ? { barcode: rawBarcode } : {}),
    ...(sourceSiteId ? { sourceSiteId } : {}),
    ...(sourceSiteName ? { sourceSiteName } : {}),
    per100g,
    at: nowIso,
  };
}

export function buildSanitizedCustomFood(
  body: Record<string, unknown>,
  opts: {
    scope: CustomFoodScope;
    ownerId: string;
    ownerRole: 'trainee' | 'coach' | 'admin';
    ownerName: string;
    traineeId?: string;
    existingItem?: CustomFoodItem;
  }
): { item?: CustomFoodItem; error?: string } {
  const name = sanitizeText(body.name, 140);
  if (name.length < 2) {
    return { error: 'יש להזין שם מוצר (לפחות 2 תווים)' };
  }

  const inputMode = body.inputMode === 'serving' ? 'serving' : 'per100g';
  const rawMacros = (body.macros && typeof body.macros === 'object'
    ? body.macros
    : body) as Record<string, unknown>;

  let per100g: MacroTargets;
  let defaultServingLabel: string | undefined;
  let defaultServingGrams: number | undefined;

  if (inputMode === 'serving') {
    const sGrams = sanitizeNumber(body.defaultServingGrams ?? body.servingGrams, 1, MAX_UNIT_GRAMS, 0);
    if (sGrams <= 0) {
      return { error: 'בהזנה לפי מנה יש להזין משקל מנה תקין בגרמים (1 עד 5000)' };
    }
    const sLabel = sanitizeText(body.defaultServingLabel ?? body.servingLabel, 50) || 'מנה';
    const servingMacros: MacroTargets = {
      calories: sanitizeNumber(rawMacros.calories, 0, 10000, 0),
      protein: sanitizeNumber(rawMacros.protein, 0, 1000, 0),
      carbs: sanitizeNumber(rawMacros.carbs, 0, 1000, 0),
      fat: sanitizeNumber(rawMacros.fat, 0, 1000, 0),
    };
    per100g = computePer100gFromServing(servingMacros, sGrams);
    defaultServingLabel = sLabel;
    defaultServingGrams = Math.round(sGrams);
  } else {
    per100g = {
      calories: Math.round(sanitizeNumber(rawMacros.calories, 0, 950, 0)),
      protein: Math.round(sanitizeNumber(rawMacros.protein, 0, 100, 0) * 100) / 100,
      carbs: Math.round(sanitizeNumber(rawMacros.carbs, 0, 100, 0) * 100) / 100,
      fat: Math.round(sanitizeNumber(rawMacros.fat, 0, 100, 0) * 100) / 100,
    };
    const optLabel = sanitizeText(body.defaultServingLabel ?? body.servingLabel, 50);
    const optGrams = sanitizeNumber(body.defaultServingGrams ?? body.servingGrams, 0, MAX_UNIT_GRAMS, 0);
    if (optLabel && optGrams > 0) {
      defaultServingLabel = optLabel;
      defaultServingGrams = Math.round(optGrams);
    }
  }

  const brand = sanitizeText(body.brand, 70) || undefined;
  const category = sanitizeText(body.category, 60) || 'מוצרים אישיים';
  const rawBarcode = typeof body.barcode === 'string' ? body.barcode.replace(/[^0-9]/g, '').slice(0, 20) : '';
  const barcode = rawBarcode.length >= 6 ? rawBarcode : undefined;

  let imageDataUrl = opts.existingItem?.imageDataUrl;
  if ('imageDataUrl' in body) {
    const rawImg = body.imageDataUrl;
    if (rawImg === null || rawImg === '') {
      imageDataUrl = undefined;
    } else if (typeof rawImg === 'string') {
      const cleaned = rawImg.trim();
      const isStorageViewUrl = isOwnMediaViewUrl(cleaned, extractMediaPathFromUrl);
      if (
        !isStorageViewUrl &&
        (cleaned.length > 260_000 ||
          !/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(cleaned))
      ) {
        return { error: 'תמונת המוצר אינה תקינה או גדולה מדי (עד ~190KB)' };
      }
      imageDataUrl = cleaned;
    }
  }

  const units = sanitizeUnitsList(body.units, defaultServingLabel, defaultServingGrams);
  const nowIso = new Date().toISOString();
  const fixedFrom = opts.existingItem ? opts.existingItem.fixedFrom : sanitizeFixSource(body.fixedFrom, nowIso);

  return {
    item: {
      id: opts.existingItem?.id || generateSecureId('cfood'),
      name,
      brand,
      category,
      barcode,
      ...(imageDataUrl ? { imageDataUrl } : {}),
      per100g,
      units,
      inputMode,
      defaultServingLabel,
      defaultServingGrams,
      scope: opts.scope,
      ownerId: opts.existingItem?.ownerId || opts.ownerId,
      ownerRole: opts.existingItem?.ownerRole || opts.ownerRole,
      ownerName: opts.existingItem?.ownerName || opts.ownerName,
      traineeId: opts.scope === 'trainee' ? opts.traineeId : undefined,
      createdAt: opts.existingItem?.createdAt || nowIso,
      updatedAt: nowIso,
      ...(fixedFrom ? { fixedFrom } : {}),
    },
  };
}

