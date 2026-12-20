/**
 * MCP dish edits (docs/specs/DISH_GROUPING_SPEC.md C1, C2): group items into one dish, split a dish back into its
 * items. Same frame as the other diary writes: live guard, CAS write, idempotency, locked dates, coach-edit gate,
 * one meal-history entry. The item-list logic is the app's own (src/lib/compositeDishes.ts), not a second copy.
 */
import type { AgentCallContext } from '@/lib/mcpGuard';
import { agentWrite, dayTotalsAll, fail, fingerprint, projectItem, safeText, totalsOf, type DiaryFail } from '@/lib/mcpDiary';
import { israelDateKey } from '@/lib/mcpWater';
import { AGENT_DEVICE_ID, appendMealHistoryEntry, dismissCoachMealAlerts } from '@/lib/mealHistory';
import { acknowledgeCoachEdits, coachEditGate, unseenCoachEdits } from '@/lib/mcpCoachEdits';
import { clampLoggedItems } from '@/lib/loggedItemClamp';
import { groupSelectedInMeal, ungroupDishInMeal, type DishEditError, type DishEditResult } from '@/lib/compositeDishes';
import type { DailyLog, LoggedFoodItem, LoggedMealEntry, MacroTargets, TraineeProfile } from '@/types/nutrition';

export const MAX_GROUP_ITEMS = 20;

/** A dish with its component ids, so the agent can edit a part next (update_food_item component_path). */
export function projectDish(it: LoggedFoodItem) {
  return {
    ...projectItem(it),
    ...(it.components?.length ? { components: it.components.slice(0, 30).map(projectItem) } : {}),
  };
}

export function dishEditFail(error: DishEditError, id?: string): DiaryFail {
  const ref = id ? ` (${safeText(id, 80)})` : '';
  switch (error) {
    case 'NOT_FOUND':
      return fail('NOT_FOUND', `Item not in this meal${ref}: use the ids from get_day for the same date and meal`);
    case 'NOT_TOP_LEVEL':
      return fail('INVALID_INPUT', `That id is a component inside a dish${ref}, not a top-level item of the meal. Split the dish first (ungroup_food_item) or use component_path`);
    case 'NOT_A_DISH':
      return fail('INVALID_INPUT', `That item is not a dish${ref}: it has no components`);
    case 'TOO_FEW':
      return fail('INVALID_INPUT', 'Give at least two different items');
    case 'DUPLICATE':
      return fail('INVALID_INPUT', 'An id is given twice');
    case 'POT_PLATE':
      return fail('INVALID_INPUT', `That dish is a plate from a home pot${ref}: its parts are raw-pot proportions, so it cannot be split or added to. Edit the plate's grams instead`);
    case 'DISH_NOT_ALLOWED':
      return fail('INVALID_INPUT', `That item is itself a dish${ref}: only plain items can be added into a dish`);
  }
}

type DishWriteResult = {
  date: string;
  meal_slot_id: string;
  slot_totals: MacroTargets;
  day_consumed: MacroTargets;
  replayed: boolean;
} & Record<string, unknown>;

/**
 * One dish edit on one meal. `gateIds`: the items the edit touches; when the coach changed one of them and the user
 * has not seen it, the coach-edit dilemma is returned for the whole meal (one decision covers the whole edit).
 */
export async function dishEditWrite<R extends DishEditResult<object>>(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; idempotency_key: string; coach_edit_decision_token?: string },
  ctx: AgentCallContext,
  now: Date,
  p: {
    tool: string;
    actionParts: unknown[];
    gateIds: string[];
    requestSummary: string;
    edit: (items: LoggedFoodItem[]) => R;
    summary: (res: Extract<R, { ok: true }>) => string;
    result: (res: Extract<R, { ok: true }>) => Record<string, unknown>;
  }
) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  if (!slotId) return fail('INVALID_INPUT', 'meal_slot_id is required (see get_day)');
  return agentWrite<DishWriteResult>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.${p.tool}:${fingerprint([date, slotId, ...p.actionParts])}`,
    date,
    replay: (t) => ({
      ok: true,
      date,
      meal_slot_id: slotId,
      slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []),
      day_consumed: dayTotalsAll(t.logs?.[date]),
      replayed: true,
    }),
    apply: (t) => {
      const day = t.logs?.[date];
      const meal = day?.meals?.[slotId];
      if (!day || !meal) return fail('NOT_FOUND', 'No such meal (see get_day)');
      const touchesCoachEdit = p.gateIds.some((id) => unseenCoachEdits(meal, id));
      let cleared = false;
      if (touchesCoachEdit) {
        const gate = coachEditGate({ traineeId, date, slotId, meal, token: input.coach_edit_decision_token, tool: p.tool, requestSummary: p.requestSummary });
        if ('block' in gate) return gate.block;
        cleared = gate.cleared;
      }
      const res = p.edit(meal.items || []);
      if (!res.ok) return dishEditFail(res.error, res.id);
      const ok = res as Extract<R, { ok: true }>;
      const nextItems = clampLoggedItems(ok.items);
      const { history } = appendMealHistoryEntry(meal, nextItems, {
        kind: 'manual_edit',
        actorId: t.id,
        actorName: t.name,
        actorRole: 'trainee',
        deviceId: AGENT_DEVICE_ID,
        summary: `${p.summary(ok)} (דרך סוכן AI)`,
      });
      const changedMeal: LoggedMealEntry = { ...meal, items: nextItems, history, updatedAt: now.toISOString() };
      const nextMeal = cleared ? acknowledgeCoachEdits(changedMeal, now.toISOString()) : changedMeal;
      const nextDay: DailyLog = { ...day, meals: { ...day.meals, [slotId]: nextMeal } };
      const nextT: TraineeProfile = { ...t, logs: { ...(t.logs || {}), [date]: nextDay } };
      return {
        next: cleared ? dismissCoachMealAlerts(nextT, date, slotId) : nextT,
        result: {
          ok: true,
          date,
          meal_slot_id: slotId,
          ...p.result(ok),
          slot_totals: totalsOf(nextItems),
          day_consumed: dayTotalsAll(nextDay),
          replayed: false,
        },
      };
    },
  });
}

/** C1: several top-level items of one meal become one dish (the app's "אחד למנה"). */
export async function groupFoodItemsForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; item_ids: string[]; title: string; idempotency_key: string; coach_edit_decision_token?: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const ids = (Array.isArray(input.item_ids) ? input.item_ids : []).slice(0, MAX_GROUP_ITEMS + 1).map((x) => safeText(x, 80));
  const title = safeText(input.title, 60);
  if (title.length < 2) return fail('INVALID_INPUT', 'title is required (2-60 chars), e.g. "טוסט"');
  if (ids.length > MAX_GROUP_ITEMS) return fail('INVALID_INPUT', `At most ${MAX_GROUP_ITEMS} items in one dish`);
  if (ids.some((id) => !id)) return fail('INVALID_INPUT', 'item_ids must be ids from get_day');
  return dishEditWrite(traineeId, input, ctx, now, {
    tool: 'group_food_items',
    actionParts: [[...ids].sort(), title],
    gateIds: ids,
    requestSummary: `group items ${ids.join(', ')} into the dish "${title}"`,
    edit: (items) => groupSelectedInMeal(items, ids, title),
    summary: (r) => `אוחדו ${ids.length} פריטים למנה "${r.dish.name}"`,
    result: (r) => ({
      dish: projectDish(r.dish),
      ...(r.flattened.length > 0 ? { flattened: r.flattened.map((n) => safeText(n, 60)) } : {}),
    }),
  });
}

/** C2: a dish becomes its components again, in place (the app's "פרק מנה"). */
export async function ungroupFoodItemForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; item_id: string; idempotency_key: string; coach_edit_decision_token?: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const itemId = safeText(input.item_id, 80);
  if (!itemId) return fail('INVALID_INPUT', 'item_id is required (a dish id from get_day)');
  let dishName = '';
  return dishEditWrite(traineeId, input, ctx, now, {
    tool: 'ungroup_food_item',
    actionParts: [itemId],
    gateIds: [itemId],
    requestSummary: `split the dish ${itemId} into its items`,
    edit: (items) => {
      dishName = items.find((i) => i.id === itemId)?.name || '';
      return ungroupDishInMeal(items, itemId);
    },
    summary: () => `פורקה המנה "${dishName}"`,
    result: (r) => ({ items: r.released.map(projectItem) }),
  });
}
