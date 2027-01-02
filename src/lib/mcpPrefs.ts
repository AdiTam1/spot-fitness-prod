/**
 * MCP stage 2c (trainee): preferences and personal catalog: favorites, serving tools and custom units, personal
 * foods, push preferences. Own data only. Sharing a food with other trainees is a coach feature and is not exposed.
 */
import type { AgentCallContext } from '@/lib/mcpGuard';
import { agentWrite, fail, loadForRead, NO_DAYS, resolveCatalog, safeText } from '@/lib/mcpDiary';
import { buildSanitizedCustomFood } from '@/lib/customFoodBuild';
import { MAX_UNIT_GRAMS } from '@/lib/itemLimits';
import { hasLengthAndWidth } from '@/lib/servingToolContext';
import { inferDropdownKind, mergeQuickChips } from '@/lib/quickTags';
import { getQuickChipsContextForTrainee } from '@/lib/serverStore';
import { sanitizeCustomUnits, sanitizeServingTools } from '@/lib/servingToolsSanitize';
import type { CustomFoodItem, TraineeCustomUnit, TraineePushPreferences, TraineeServingTool } from '@/types/nutrition';

const MAX_FAVORITES = 50;
const MAX_TOOLS = 50;
const MAX_UNITS = 80;
const MAX_CUSTOM_FOODS = 150;
const R = (scope: 'prefs:read') => scope;

const projFood = (c: CustomFoodItem) => ({
  id: c.id,
  name: safeText(c.name, 140),
  ...(c.brand ? { brand: safeText(c.brand, 70) } : {}),
  category: safeText(c.category, 60) || null,
  barcode: c.barcode ?? null,
  per_100g: { calories: c.per100g.calories, protein: c.per100g.protein, carbs: c.per100g.carbs, fat: c.per100g.fat },
  units: (c.units || []).slice(0, 8).map((u) => ({ label: safeText(u.label, 70), grams: u.grams })),
  default_serving: c.defaultServingGrams ? { label: safeText(c.defaultServingLabel, 50), grams: c.defaultServingGrams } : null,
});
const projTool = (x: TraineeServingTool) => ({
  id: x.id, name: safeText(x.name, 60), kind: x.kind,
  shape: x.shape === 'rect' ? 'rectangular' : x.shape ?? null,
  ...(hasLengthAndWidth(x.shape) ? { length_cm: x.diameterCm ?? null, width_cm: x.widthCm ?? null } : { diameter_cm: x.diameterCm ?? null }),
  depth_cm: x.depthCm ?? null, volume_ml: x.volumeMl ?? null,
  empty_weight_grams: x.emptyWeightGrams ?? null, notes: safeText(x.notes, 180) || null,
});
const projUnit = (x: TraineeCustomUnit) => ({
  id: x.id, unit_name: safeText(x.unitName, 60), grams: x.grams,
  food_name_keyword: safeText(x.foodNameKeyword, 60) || null, serving_tool_id: x.servingToolId ?? null, notes: safeText(x.notes, 140) || null,
});

// ───────── reads ─────────

export async function getPrefsForAgent(traineeId: string, ctx: AgentCallContext, now: Date = new Date()) {
  const loaded = await loadForRead(traineeId, ctx, now, R('prefs:read'), NO_DAYS);
  if (!loaded.ok) return loaded;
  const t = loaded.t;
  const favs = await Promise.all(
    (t.favoriteFoodIds || []).slice(0, MAX_FAVORITES).map(async (id) => {
      const mine = t.customFoods?.find((c) => c.id === id);
      const f = mine ? null : await resolveCatalog(id, traineeId).catch(() => null);
      return { id, name: safeText(mine?.name ?? f?.name, 80) || null, custom: Boolean(mine) };
    })
  );
  const push = t.pushPreferences ?? { aiMealReady: true, coachMessages: true, coachMealChanges: true };
  const shared = await getQuickChipsContextForTrainee(t.groupId).catch(() => null);
  const tags = mergeQuickChips(t.recentContextChips || [], shared?.groupQuickChips || [], shared?.globalQuickChips || []).slice(0, 24);
  return {
    ok: true as const,
    favorites: favs,
    serving_tools: (t.customServingTools || []).map(projTool),
    custom_units: (t.customFoodUnits || []).map(projUnit),
    meal_tags: tags.map((c) => ({ tag: safeText(c.label, 60), category: c.category, takes_amount: Boolean(inferDropdownKind(c)) })),
    custom_foods: (t.customFoods || []).map(projFood),
    push: {
      ai_meal_ready: Boolean(push.aiMealReady),
      coach_messages: Boolean(push.coachMessages),
      coach_meal_changes: push.coachMealChanges !== false,
      device_push_enabled: (t.fcmTokens?.length ?? 0) > 0 || (t.webPushSubscriptions?.length ?? 0) > 0,
    },
  };
}

// ───────── favorites ─────────

export async function setFavoriteForAgent(
  traineeId: string,
  input: { food_id: string; favorite: boolean; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const id = safeText(input.food_id, 120);
  if (!id) return fail('INVALID_INPUT', 'food_id is required (catalog_id from search_food)');
  if (input.favorite) {
    const known = await resolveCatalog(id, traineeId).catch(() => null);
    if (!known) return fail('INVALID_INPUT', 'food_id was not found (use search_food)');
  }
  return agentWrite<{ food_id: string; favorite: boolean; favorites_count: number; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.set_favorite:${id}:${input.favorite}`,
    scope: 'prefs:write',
    replay: (t) => ({ ok: true, food_id: id, favorite: input.favorite, favorites_count: (t.favoriteFoodIds || []).length, replayed: true }),
    apply: (t) => {
      const cur = t.favoriteFoodIds || [];
      if (input.favorite && !cur.includes(id) && cur.length >= MAX_FAVORITES) return fail('INVALID_INPUT', `At most ${MAX_FAVORITES} favorites`);
      const next = input.favorite ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id);
      return { next: { ...t, favoriteFoodIds: next }, result: { ok: true, food_id: id, favorite: input.favorite, favorites_count: next.length, replayed: false } };
    },
  });
}

// ───────── serving tools and units ─────────

export async function upsertServingToolForAgent(
  traineeId: string,
  input: { id?: string; name: string; kind?: string; shape?: 'round' | 'oval' | 'rectangular'; diameter_cm?: number; length_cm?: number; width_cm?: number; depth_cm?: number; volume_ml?: number; empty_weight_grams?: number; notes?: string; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const sides = input.length_cm !== undefined || input.width_cm !== undefined;
  if (sides && (input.shape === 'round' || input.diameter_cm !== undefined)) {
    return fail('INVALID_INPUT', 'A round tool has diameter_cm; a rectangular or oval one has length_cm and width_cm. Do not mix them');
  }
  if ((input.shape === 'rectangular' || input.shape === 'oval') && input.diameter_cm !== undefined) {
    return fail('INVALID_INPUT', 'A rectangular or oval tool has no diameter: send length_cm and width_cm');
  }
  const shape = input.shape === 'rectangular' || (sides && !input.shape) ? 'rect' : input.shape;
  const cleaned = sanitizeServingTools([{ id: input.id, name: input.name, kind: input.kind, shape, widthCm: input.width_cm, diameterCm: input.length_cm ?? input.diameter_cm, depthCm: input.depth_cm, volumeMl: input.volume_ml, emptyWeightGrams: input.empty_weight_grams, notes: input.notes }]);
  if (!cleaned.length) return fail('INVALID_INPUT', 'name is required');
  const tool = cleaned[0];
  return agentWrite<{ tool: ReturnType<typeof projTool>; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.upsert_tool:${tool.name}:${tool.kind}:${tool.diameterCm ?? ''}:${tool.depthCm ?? ''}:${tool.volumeMl ?? ''}::${input.id ?? ''}${tool.emptyWeightGrams ? `:e${tool.emptyWeightGrams}` : ''}${tool.shape ? `:${tool.shape}${tool.widthCm ?? ''}` : ''}`,
    scope: 'prefs:write',
    replay: (t) => ({ ok: true, tool: projTool((t.customServingTools || []).find((x) => x.name === tool.name) ?? tool), replayed: true }),
    apply: (t) => {
      const cur = t.customServingTools || [];
      const exists = input.id ? cur.some((x) => x.id === input.id) : false;
      if (input.id && !exists) return fail('NOT_FOUND', 'No such serving tool (see get_preferences)');
      if (!exists && cur.length >= MAX_TOOLS) return fail('INVALID_INPUT', `At most ${MAX_TOOLS} serving tools`);
      // An agent with an older tool description does not know the empty weight or the shape: an edit without them must
      // not erase them. Going to round drops the width.
      const old = cur.find((x) => x.id === input.id);
      // New sides without a shape: an oval tool stays oval.
      const keptShape = input.shape || old?.shape !== 'oval' || !sides ? tool.shape ?? old?.shape : 'oval';
      const saved = exists
        ? {
            ...tool,
            id: input.id!,
            defaultFoodGrams: old?.defaultFoodGrams,
            emptyWeightGrams: tool.emptyWeightGrams ?? old?.emptyWeightGrams,
            shape: keptShape,
            widthCm: hasLengthAndWidth(keptShape) ? tool.widthCm ?? old?.widthCm : undefined,
            diameterCm: tool.diameterCm ?? (hasLengthAndWidth(keptShape) && hasLengthAndWidth(old?.shape) ? old?.diameterCm : undefined),
          }
        : tool;
      const next = exists ? cur.map((x) => (x.id === input.id ? saved : x)) : [...cur, tool];
      return { next: { ...t, customServingTools: next }, result: { ok: true, tool: projTool(saved), replayed: false } };
    },
  });
}

export async function deleteServingToolForAgent(traineeId: string, input: { id: string; idempotency_key: string }, ctx: AgentCallContext, now: Date = new Date()) {
  const id = safeText(input.id, 60);
  return agentWrite<{ deleted_id: string; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.delete_tool:${id}`,
    scope: 'prefs:write',
    replay: () => ({ ok: true, deleted_id: id, replayed: true }),
    apply: (t) => {
      const cur = t.customServingTools || [];
      if (!cur.some((x) => x.id === id)) return fail('NOT_FOUND', 'No such serving tool (see get_preferences)');
      // units that pointed at this tool keep their grams but lose the link
      const units = (t.customFoodUnits || []).map((u) => (u.servingToolId === id ? { ...u, servingToolId: undefined } : u));
      return { next: { ...t, customServingTools: cur.filter((x) => x.id !== id), customFoodUnits: units }, result: { ok: true, deleted_id: id, replayed: false } };
    },
  });
}

export async function upsertCustomUnitForAgent(
  traineeId: string,
  input: { id?: string; unit_name: string; grams: number; food_name_keyword?: string; serving_tool_id?: string; notes?: string; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  if (!(Number.isFinite(input.grams) && input.grams >= 1 && input.grams <= MAX_UNIT_GRAMS)) return fail('INVALID_INPUT', `grams must be between 1 and ${MAX_UNIT_GRAMS}`);
  const cleaned = sanitizeCustomUnits([{ id: input.id, unitName: input.unit_name, grams: input.grams, foodNameKeyword: input.food_name_keyword, servingToolId: input.serving_tool_id, notes: input.notes }]);
  if (!cleaned.length) return fail('INVALID_INPUT', 'unit_name is required');
  const unit = cleaned[0];
  return agentWrite<{ unit: ReturnType<typeof projUnit>; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.upsert_unit:${unit.unitName}:${unit.grams}:${unit.foodNameKeyword ?? ''}:${unit.servingToolId ?? ''}:${input.id ?? ''}`,
    scope: 'prefs:write',
    replay: (t) => ({ ok: true, unit: projUnit((t.customFoodUnits || []).find((x) => x.unitName === unit.unitName) ?? unit), replayed: true }),
    apply: (t) => {
      const cur = t.customFoodUnits || [];
      if (unit.servingToolId && !(t.customServingTools || []).some((x) => x.id === unit.servingToolId)) return fail('INVALID_INPUT', 'serving_tool_id does not exist (see get_preferences)');
      const exists = input.id ? cur.some((x) => x.id === input.id) : false;
      if (input.id && !exists) return fail('NOT_FOUND', 'No such unit (see get_preferences)');
      if (!exists && cur.length >= MAX_UNITS) return fail('INVALID_INPUT', `At most ${MAX_UNITS} units`);
      const next = exists ? cur.map((x) => (x.id === input.id ? { ...unit, id: input.id! } : x)) : [...cur, unit];
      return { next: { ...t, customFoodUnits: next }, result: { ok: true, unit: projUnit(exists ? { ...unit, id: input.id! } : unit), replayed: false } };
    },
  });
}

export async function deleteCustomUnitForAgent(traineeId: string, input: { id: string; idempotency_key: string }, ctx: AgentCallContext, now: Date = new Date()) {
  const id = safeText(input.id, 60);
  return agentWrite<{ deleted_id: string; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.delete_unit:${id}`,
    scope: 'prefs:write',
    replay: () => ({ ok: true, deleted_id: id, replayed: true }),
    apply: (t) => {
      const cur = t.customFoodUnits || [];
      if (!cur.some((x) => x.id === id)) return fail('NOT_FOUND', 'No such unit (see get_preferences)');
      return { next: { ...t, customFoodUnits: cur.filter((x) => x.id !== id) }, result: { ok: true, deleted_id: id, replayed: false } };
    },
  });
}

// ───────── personal foods ─────────

export interface CustomFoodInput {
  id?: string;
  name: string;
  brand?: string;
  category?: string;
  barcode?: string;
  /** per100g: values are per 100 g. serving: values are per ONE serving of serving_grams. */
  input_mode?: 'per100g' | 'serving';
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  serving_label?: string;
  serving_grams?: number;
  idempotency_key: string;
}

export async function upsertCustomFoodForAgent(traineeId: string, input: CustomFoodInput, ctx: AgentCallContext, now: Date = new Date()) {
  return agentWrite<{ food: ReturnType<typeof projFood>; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.upsert_food:${input.id ?? ''}:${input.name}:${input.input_mode ?? 'per100g'}:${input.calories}:${input.protein}:${input.carbs}:${input.fat}:${input.serving_grams ?? ''}:${input.serving_label ?? ''}:${input.barcode ?? ''}:${input.brand ?? ''}:${input.category ?? ''}`,
    scope: 'prefs:write',
    replay: (t) => {
      const f = (t.customFoods || []).find((c) => c.name === safeText(input.name, 140));
      return f ? { ok: true, food: projFood(f), replayed: true } : fail('NOT_FOUND', 'Not found');
    },
    apply: (t) => {
      const cur = t.customFoods || [];
      const existing = input.id ? cur.find((c) => c.id === input.id) : undefined;
      if (input.id && !existing) return fail('NOT_FOUND', 'No such personal food (see get_preferences)');
      if (!existing && cur.length >= MAX_CUSTOM_FOODS) return fail('INVALID_INPUT', `At most ${MAX_CUSTOM_FOODS} personal foods`);
      // Edit = change only what the agent sent: omitted fields keep the stored value (the app's form always sends the
      // whole food, so without this an agent fixing one number wiped the units, barcode, brand and category).
      // An explicit empty string clears brand / barcode.
      const keep = <T,>(sent: T | undefined, stored: T | undefined) => (sent !== undefined ? sent : stored);
      const built = buildSanitizedCustomFood(
        {
          name: input.name,
          brand: keep(input.brand, existing?.brand),
          category: keep(input.category, existing?.category),
          barcode: keep(input.barcode, existing?.barcode),
          inputMode: input.input_mode, calories: input.calories, protein: input.protein, carbs: input.carbs, fat: input.fat,
          defaultServingLabel: keep(input.serving_label, existing?.defaultServingLabel),
          defaultServingGrams: keep(input.serving_grams, existing?.defaultServingGrams),
          ...(existing?.units ? { units: existing.units } : {}),
        },
        { scope: 'trainee', ownerId: t.id, ownerRole: 'trainee', ownerName: t.name, traineeId: t.id, existingItem: existing }
      );
      if (!built.item) return fail('INVALID_INPUT', built.error || 'Invalid food');
      const item = built.item;
      const next = existing ? cur.map((c) => (c.id === item.id ? item : c)) : [item, ...cur].slice(0, MAX_CUSTOM_FOODS);
      return { next: { ...t, customFoods: next }, result: { ok: true, food: projFood(item), replayed: false } };
    },
  });
}

export async function deleteCustomFoodForAgent(traineeId: string, input: { id: string; idempotency_key: string }, ctx: AgentCallContext, now: Date = new Date()) {
  const id = safeText(input.id, 80);
  return agentWrite<{ deleted_id: string; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.delete_food:${id}`,
    scope: 'prefs:write',
    replay: () => ({ ok: true, deleted_id: id, replayed: true }),
    apply: (t) => {
      const cur = t.customFoods || [];
      if (!cur.some((c) => c.id === id)) return fail('NOT_FOUND', 'No such personal food (see get_preferences)');
      // meals already logged keep their own copy of the values; only the personal catalog entry (and its favorite) goes
      return {
        next: { ...t, customFoods: cur.filter((c) => c.id !== id), favoriteFoodIds: (t.favoriteFoodIds || []).filter((x) => x !== id) },
        result: { ok: true, deleted_id: id, replayed: false },
      };
    },
  });
}

// ───────── push preferences (only what the device already allows) ─────────

export async function setPushPrefsForAgent(
  traineeId: string,
  input: { ai_meal_ready?: boolean; coach_messages?: boolean; coach_meal_changes?: boolean; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  if (input.ai_meal_ready === undefined && input.coach_messages === undefined && input.coach_meal_changes === undefined) {
    return fail('INVALID_INPUT', 'Give at least one of ai_meal_ready, coach_messages, coach_meal_changes');
  }
  return agentWrite<{ push: { ai_meal_ready: boolean; coach_messages: boolean; coach_meal_changes: boolean }; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.push_prefs:${input.ai_meal_ready ?? ''}:${input.coach_messages ?? ''}:${input.coach_meal_changes ?? ''}`,
    scope: 'prefs:write',
    replay: (t) => {
      const p = t.pushPreferences;
      return { ok: true, push: { ai_meal_ready: Boolean(p?.aiMealReady), coach_messages: Boolean(p?.coachMessages), coach_meal_changes: p?.coachMealChanges !== false }, replayed: true };
    },
    apply: (t) => {
      const cur: TraineePushPreferences = t.pushPreferences ?? { aiMealReady: true, coachMessages: true, coachMealChanges: true };
      const deviceOk = (t.fcmTokens?.length ?? 0) > 0 || (t.webPushSubscriptions?.length ?? 0) > 0;
      const enabling = [input.ai_meal_ready, input.coach_messages, input.coach_meal_changes].some((v) => v === true);
      // Turning notifications ON only makes sense (and is only allowed) when the device has already granted push.
      if (enabling && !deviceOk) return fail('NOT_ENABLED_ON_DEVICE', 'Notifications are not allowed on any of the user\'s devices. The user must allow them in the app on the device first. Turning them off is always possible.');
      const next: TraineePushPreferences = {
        aiMealReady: input.ai_meal_ready ?? cur.aiMealReady,
        coachMessages: input.coach_messages ?? cur.coachMessages,
        coachMealChanges: input.coach_meal_changes ?? cur.coachMealChanges,
      };
      return {
        next: { ...t, pushPreferences: next },
        result: { ok: true, push: { ai_meal_ready: next.aiMealReady, coach_messages: next.coachMessages, coach_meal_changes: next.coachMealChanges !== false }, replayed: false },
      };
    },
  });
}
