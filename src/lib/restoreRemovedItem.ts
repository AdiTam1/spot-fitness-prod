/** Brings back ONE item that was taken out of a meal (the app's restore card and the MCP tool share it). Pure. */
import { appendMealHistoryEntry, stripTransientCoachBadges } from '@/lib/mealHistory';
import type { LoggedFoodItem, LoggedMealEntry } from '@/types/nutrition';

export interface RemovedItemRef {
  /** pendingCoachDeletedItems id */
  noticeId?: string;
  /** the history event that removed it, with itemId when it removed several */
  historyEventId?: string;
  itemId?: string;
}

export type RestoreRemovedResult =
  | { kind: 'not_found' }
  /** Nothing is added (it would count twice); `meal` only drops the stale notice. */
  | { kind: 'already_in_meal'; meal: LoggedMealEntry }
  | { kind: 'already_in_dish'; meal: LoggedMealEntry; dishName: string; split: boolean }
  | { kind: 'restored'; meal: LoggedMealEntry; item: LoggedFoodItem };

export function restoreRemovedItem(
  meal: LoggedMealEntry,
  ref: RemovedItemRef,
  by: { actorId: string; actorName: string; deviceId?: string; nowIso: string; updatedAt: string; viaAgent?: boolean }
): RestoreRemovedResult {
  const { noticeId, historyEventId, itemId } = ref;
  let restoredItem: LoggedFoodItem | undefined;
  let nextNotices = meal.pendingCoachDeletedItems || [];
  let removedByCoach = false;

  if (noticeId) {
    const found = nextNotices.find((n) => n.id === noticeId);
    if (found) {
      restoredItem = found.item;
      removedByCoach = true;
      nextNotices = nextNotices.filter((n) => n.id !== noticeId);
    }
  }
  if (!restoredItem && historyEventId) {
    const hEv = (meal.history || []).find((h) => h.id === historyEventId);
    const ch = hEv?.itemChanges?.find(
      (c) => c.changeKind === 'removed' && c.removedItem && (!itemId || c.itemId === itemId)
    );
    if (ch?.removedItem) {
      restoredItem = ch.removedItem;
      removedByCoach = hEv?.actorRole !== 'trainee';
      nextNotices = nextNotices.filter((n) => n.item.id !== ch.itemId);
    }
  }
  if (!restoredItem && itemId) {
    const found = nextNotices.find((n) => n.item.id === itemId);
    if (found) {
      restoredItem = found.item;
      removedByCoach = true;
      nextNotices = nextNotices.filter((n) => n.id !== found.id);
    }
  }
  if (!restoredItem) return { kind: 'not_found' };

  const notices = (list: typeof nextNotices) => ({ pendingCoachDeletedItems: list.length > 0 ? list : undefined });
  const restoredId = restoredItem.id;
  if ((meal.items || []).some((x) => x.id === restoredId)) {
    // Restored already (a second tap, another device): adding it again would count it twice.
    return { kind: 'already_in_meal', meal: { ...meal, ...notices(nextNotices.filter((n) => n.item.id !== restoredId)) } };
  }
  const restoredCompIds = new Set((restoredItem.components || []).map((c) => c.id));
  // still in the meal: the item inside a dish (grouped), or the parts of a split dish as top-level items
  const ownerDish =
    (meal.items || []).find((x) => (x.components || []).some((c) => c.id === restoredId)) ||
    (meal.items || []).find((x) => restoredCompIds.has(x.id) || (x.components || []).some((c) => restoredCompIds.has(c.id)));
  if (ownerDish) {
    // Notices written before grouping was told apart from deleting can point at such an item: drop the stale
    // notice, add nothing.
    return {
      kind: 'already_in_dish',
      dishName: restoredCompIds.has(ownerDish.id) ? restoredItem.name || 'מנה' : ownerDish.name || 'מנה',
      split: restoredCompIds.size > 0,
      meal: { ...meal, ...notices(nextNotices), updatedAt: by.updatedAt },
    };
  }

  const item: LoggedFoodItem = stripTransientCoachBadges([restoredItem])[0];
  const items = [...(meal.items || []), item];
  const { history } = appendMealHistoryEntry(meal, items, {
    timestamp: by.nowIso,
    kind: 'restore_deleted',
    actorId: by.actorId,
    actorName: by.actorName,
    actorRole: 'trainee',
    deviceId: by.deviceId,
    summary: `${removedByCoach ? 'שחזור פריט שנמחק ע"י מאמן' : 'שחזור פריט שהוסר'}${by.viaAgent ? ' דרך סוכן AI' : ''}: ${item.name}`,
  });
  return { kind: 'restored', item, meal: { ...meal, items, ...notices(nextNotices), history, updatedAt: by.updatedAt } };
}
