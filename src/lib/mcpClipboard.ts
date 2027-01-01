/**
 * MCP copy / move of diary food: the app's copy, cut + paste, duplicate and "הוצא מהמנה". An agent has no clipboard, so
 * one call names the source and the target. The item rules are the app's own (src/lib/mealClipboard.ts).
 * Both meals are in the trainee's row, so a move is ONE atomic write: the food is never lost or left in both meals.
 * Only this trainee's own diary: a token belongs to one trainee, so there is no copying between trainees here.
 */
import type { AgentCallContext } from '@/lib/mcpGuard';
import {
  agentWrite, dayTotalsAll, dishEditFail, emptyDay, fail, fingerprint, isValidDateKey, projectDish, safeText, totalsOf,
  type DiaryFail, type ProjectedDish,
} from '@/lib/mcpDiary';
import { israelDateKey } from '@/lib/mcpWater';
import { AGENT_DEVICE_ID, appendMealHistoryEntry, dismissCoachMealAlerts, photoLabelFields, photoLabelsOf, resolveMealPhotos } from '@/lib/mealHistory';
import { acknowledgeCoachEdits, coachEditGate, unseenCoachEdits } from '@/lib/mcpCoachEdits';
import { clampLoggedItems } from '@/lib/loggedItemClamp';
import { extractComponentFromDish, hasCompositeComponents } from '@/lib/compositeDishes';
import { resolveTraineeMealSlotForEditing } from '@/lib/mealSlots';
import {
  clipboardTitle, collectClipboardEntries, duplicateSelected, pasteIntoDishes, pasteIntoMeal, pasteNote, pastePhotos, removeCutSources,
  type ClipboardRef, type MealClipboard, type PasteResult,
} from '@/lib/mealClipboard';
import { goesAlong } from '@/lib/mealUploads';
import type { DailyLog, LoggedFoodItem, LoggedMealEntry, MacroTargets, MealHistoryEventKind, TraineeProfile } from '@/types/nutrition';

export interface CopyMoveInput {
  from_meal: { date?: string; meal_slot_id: string; item_ids?: string[] };
  to_meal?: { date?: string; meal_slot_id: string; into_dish_ids?: string[] };
  idempotency_key: string;
  coach_edit_decision_token?: string;
}

type CopyMoveResult = {
  date: string;
  meal_slot_id: string;
  /** what the call added or moved (inside a dish: the updated dishes) */
  items: ProjectedDish[];
  slot_totals: MacroTargets;
  day_consumed: MacroTargets;
  /** a move between two meals: what is left where the food came from */
  source?: { date: string; meal_slot_id: string; slot_totals: MacroTargets };
  /** photos that went along with the food, and those that did not because the target is full */
  images_copied?: number;
  images_moved?: number;
  images_left_in_source?: number;
  /** the description of the source meal went along; left = no room for it in the target's description */
  note_copied?: boolean;
  note_moved?: boolean;
  note_left_in_source?: boolean;
  replayed: boolean;
};

const byId = (items: LoggedFoodItem[], ids: Set<string>) => items.filter((i) => ids.has(i.id) || i.components?.some((c) => ids.has(c.id)));

function pasteFail(r: Extract<PasteResult, { ok: false }>, dishId?: string): DiaryFail {
  if (r.error === 'FULL') return fail('MEAL_FULL', 'Nothing was changed: the target meal or dish would hold more than the maximum number of items');
  if (r.error === 'SELF') return fail('INVALID_INPUT', 'A dish, or a part of it, cannot be moved into that same dish');
  if (r.error === 'NOT_A_DISH' || r.error === 'POT_PLATE') return dishEditFail(r.error, dishId);
  return fail('INVALID_INPUT', 'Nothing to copy');
}

async function copyOrMove(mode: 'copy' | 'move', traineeId: string, input: CopyMoveInput, ctx: AgentCallContext, now: Date) {
  const tool = mode === 'copy' ? 'copy_food_items' : 'move_food_items';
  const today = israelDateKey(now);
  const srcDate = input.from_meal?.date ?? today;
  const srcSlot = safeText(input.from_meal?.meal_slot_id, 60);
  const ids = input.from_meal?.item_ids?.map((id) => safeText(id, 80));
  const to = input.to_meal;
  // Without its own date the target is today, like every other write; "same meal" is said by omitting to_meal.
  const date = to ? to.date ?? today : srcDate;
  const slotId = to ? safeText(to.meal_slot_id, 60) : srcSlot;
  const dishIds = to?.into_dish_ids?.map((id) => safeText(id, 80));
  if (!isValidDateKey(srcDate)) return fail('INVALID_INPUT', 'from_meal.date must be YYYY-MM-DD');
  if (!srcSlot || !slotId) return fail('INVALID_INPUT', 'meal_slot_id is required (from get_day.slots)');
  for (const list of [ids, dishIds]) {
    if (list && (list.length === 0 || list.some((id) => !id))) return fail('INVALID_INPUT', 'An id list must hold ids from get_day, or be omitted');
    if (list && new Set(list).size !== list.length) return fail('INVALID_INPUT', 'An id is given twice');
  }
  if (!to && !ids) return fail('INVALID_INPUT', 'Give to_meal, or item_ids to work inside the same meal');
  const sameMeal = srcDate === date && srcSlot === slotId;

  return agentWrite<CopyMoveResult>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.${tool}:${fingerprint([srcDate, srcSlot, ids ?? '', to ? [date, slotId, dishIds ?? ''] : ''])}`,
    alsoScopes: ['diary:read'],
    date,
    // a move writes the source day too, so it answers to the same date rules
    ...(mode === 'move' && srcDate !== date ? { alsoDate: srcDate } : {}),
    replay: (t) => ({
      ok: true,
      date,
      meal_slot_id: slotId,
      items: [],
      slot_totals: totalsOf(t.logs?.[date]?.meals?.[slotId]?.items || []),
      day_consumed: dayTotalsAll(t.logs?.[date]),
      replayed: true,
    }),
    apply: (t) => {
      const srcMeal = t.logs?.[srcDate]?.meals?.[srcSlot];
      const srcItems = srcMeal?.items || [];
      if (!srcMeal || srcItems.length === 0) return fail('NOT_FOUND', 'The source meal has no items on that date (see get_day for the same date)');
      const known = new Set(srcItems.flatMap((i) => [i.id, ...(i.components || []).map((c) => c.id)]));
      const missing = ids?.find((id) => !known.has(id));
      if (missing) return fail('NOT_FOUND', `Not in the source meal (${missing}): use item or component ids from get_day for the same date and meal`);
      const picked = new Set(ids ?? srcItems.map((i) => i.id));

      const day = t.logs?.[date] ?? emptyDay(t, date);
      const meal = day.meals?.[slotId];
      const items = meal?.items || [];
      if (!meal && resolveTraineeMealSlotForEditing(t, slotId, { date, dayType: day.dayType }).isOrphan) {
        return fail('UNKNOWN_SLOT', 'to_meal.meal_slot_id is not a slot of this trainee on that date (see get_day.slots for the same date)');
      }
      for (const id of dishIds || []) {
        const dish = items.find((i) => i.id === id);
        if (!dish) return dishEditFail(items.some((i) => i.components?.some((c) => c.id === id)) ? 'NOT_TOP_LEVEL' : 'NOT_FOUND', id);
        if (!hasCompositeComponents(dish)) return dishEditFail('NOT_A_DISH', id);
      }

      const entries = collectClipboardEntries(srcItems, picked);
      const title = safeText(clipboardTitle(entries), 80);

      // Items a coach changed and the user has not seen: the user decides first, as in every other edit.
      const touchedTarget = to ? dishIds || [] : [...picked];
      const touchedSource = mode === 'move' ? byId(srcItems, picked).map((i) => i.id) : [];
      const gateTarget = byId(items, new Set([...touchedTarget, ...(sameMeal ? touchedSource : [])])).some((i) => unseenCoachEdits(meal, i.id));
      const gateSource = !sameMeal && touchedSource.some((id) => unseenCoachEdits(srcMeal, id));
      if (gateTarget && gateSource) {
        return fail('COACH_EDIT_UNSEEN', 'The coach changed both meals and the user has not seen it, so nothing was changed. Do it in two steps, and let the user decide on each meal: copy_food_items into the target dish, then remove_food_item in the source.');
      }
      let clearTarget = false;
      let clearSource = false;
      if (gateTarget || gateSource) {
        const gate = coachEditGate({
          traineeId,
          date: gateSource ? srcDate : date,
          slotId: gateSource ? srcSlot : slotId,
          meal: gateSource ? srcMeal : meal,
          token: input.coach_edit_decision_token,
          tool,
          requestSummary: `${mode} "${title}"`,
        });
        if ('block' in gate) return gate.block;
        clearTarget = gateTarget && gate.cleared;
        clearSource = gateSource && gate.cleared;
      }

      let nextItems: LoggedFoodItem[];
      let shownIds: string[];
      let summary: string;
      let kind: MealHistoryEventKind = 'manual_edit';
      if (!to && mode === 'move') {
        // "הוצא מהמנה"; the last one first, so the parts end up right after the dish in their own order
        let cur = srcItems;
        for (const id of [...(ids || [])].reverse()) {
          const dish = cur.find((i) => i.components?.some((c) => c.id === id));
          if (!dish) return fail('INVALID_INPUT', `${id} is already a separate item of this meal. Give to_meal to move it elsewhere; without to_meal only parts of a dish can be taken out.`);
          if (dish.components!.length === 1) return fail('INVALID_INPUT', 'A dish must keep at least one part. To turn a whole dish into separate items use ungroup_food_item.');
          const r = extractComponentFromDish(cur, dish.id, id);
          if (!r.ok) return dishEditFail(r.error, r.id);
          cur = r.items;
        }
        nextItems = cur;
        shownIds = ids || [];
        summary = `הוצא מהמנה: ${title}`;
      } else {
        const clip: MealClipboard = { mode: mode === 'move' ? 'cut' : 'copy', traineeId, title, entries };
        const target = { traineeId, moveWithin: mode === 'move' && sameMeal };
        const r = !to ? duplicateSelected(srcItems, picked) : dishIds ? pasteIntoDishes(items, dishIds, clip, target) : pasteIntoMeal(items, clip, target);
        if (!r.ok) return pasteFail(r, dishIds?.[0]);
        nextItems = r.items;
        shownIds = dishIds || r.pastedIds.flat();
        const names = dishIds ? nextItems.filter((i) => dishIds.includes(i.id)).map((i) => `"${safeText(i.name, 40)}"`).join(', ') : '';
        const verb = !to ? 'שוכפל' : mode === 'move' ? 'הועבר' : 'הועתק';
        summary = `${verb}${names ? ` לתוך ${names}` : ''}: ${title}`;
        if (to && !dishIds && !target.moveWithin) kind = 'manual_add';
      }

      let nextT: TraineeProfile = t;
      const write = (d: string, slot: string, before: LoggedMealEntry | undefined, after: LoggedFoodItem[], k: MealHistoryEventKind, text: string, clear: boolean, extra: Partial<LoggedMealEntry> = {}) => {
        const clamped = clampLoggedItems(after);
        const { history } = appendMealHistoryEntry(before, clamped, {
          kind: k, actorId: t.id, actorName: t.name, actorRole: 'trainee', deviceId: AGENT_DEVICE_ID, summary: `${text} (דרך סוכן AI)`,
        });
        const changed: LoggedMealEntry = { ...(before ?? { mealSlotId: slot, items: [], updatedAt: '' }), mealSlotId: slot, items: clamped, history, updatedAt: now.toISOString(), ...extra };
        const base: DailyLog = nextT.logs?.[d] ?? emptyDay(t, d);
        const nextDay: DailyLog = { ...base, meals: { ...(base.meals || {}), [slot]: clear ? acknowledgeCoachEdits(changed, now.toISOString()) : changed } };
        nextT = { ...nextT, logs: { ...(nextT.logs || {}), [d]: nextDay } };
        if (clear) nextT = dismissCoachMealAlerts(nextT, d, slot);
        return clamped;
      };
      // Photos and the description go along by the app's rule (mealUploads.ts): with all the food of their upload.
      const photoFields = (photos: string[]) => ({ photoDataUrl: photos[0], photoDataUrls: photos });
      const srcPhotos = resolveMealPhotos(srcMeal);
      const along = sameMeal ? { photos: [] } : goesAlong(srcMeal, { items: srcItems, photos: srcPhotos, note: srcMeal.photoNote }, picked);
      const extras: MealClipboard = { mode: 'copy', traineeId, title, entries, photos: along.photos, note: along.note };
      const pics = along.photos.length > 0 ? pastePhotos(resolveMealPhotos(meal), extras, traineeId) : null;
      const note = along.note ? pasteNote(meal?.photoNote, extras, traineeId) : null;
      const arrived = along.photos.filter((u) => pics?.photos.includes(u));
      const written = write(date, slotId, meal, nextItems, kind, summary, clearTarget, {
        ...(pics ? { ...photoFields(pics.photos), ...photoLabelFields(meal, photoLabelsOf(srcMeal, arrived)) } : {}),
        ...(note ? { photoNote: note.note } : {}),
      });
      let source: CopyMoveResult['source'];
      if (mode === 'move' && !sameMeal) {
        const left = removeCutSources(srcItems, entries.flatMap((e): ClipboardRef[] => (e.ref ? [e.ref] : []))).items;
        const kept = write(srcDate, srcSlot, srcMeal, left, 'manual_remove', `הועבר לארוחה אחרת: ${title}`, clearSource, {
          ...(arrived.length > 0 ? photoFields(srcPhotos.filter((u) => !arrived.includes(u))) : {}),
          ...(note && !note.left ? { photoNote: '' } : {}),
        });
        source = { date: srcDate, meal_slot_id: srcSlot, slot_totals: totalsOf(kept) };
      }
      const shown = byId(written, new Set(shownIds));
      return {
        next: nextT,
        result: {
          ok: true,
          date,
          meal_slot_id: slotId,
          items: shown.map(projectDish),
          slot_totals: totalsOf(written),
          day_consumed: dayTotalsAll(nextT.logs?.[date]),
          ...(source ? { source } : {}),
          ...(pics ? { [mode === 'move' ? 'images_moved' : 'images_copied']: arrived.length, ...(pics.left > 0 ? { images_left_in_source: pics.left } : {}) } : {}),
          ...(note ? (note.left ? { note_left_in_source: true } : { [mode === 'move' ? 'note_moved' : 'note_copied']: true }) : {}),
          replayed: false,
        },
      };
    },
  });
}

export const copyFoodItemsForAgent = (traineeId: string, input: CopyMoveInput, ctx: AgentCallContext, now: Date = new Date()) =>
  copyOrMove('copy', traineeId, input, ctx, now);
export const moveFoodItemsForAgent = (traineeId: string, input: CopyMoveInput, ctx: AgentCallContext, now: Date = new Date()) =>
  copyOrMove('move', traineeId, input, ctx, now);
