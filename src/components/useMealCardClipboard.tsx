'use client';

import React, { useEffect, useRef, useState } from 'react';
import { notifications } from '@mantine/notifications';
import { ClipboardPaste, Copy, MoreVertical, Scissors } from 'lucide-react';
import type { DailyLog, LoggedFoodItem, LoggedMealEntry, MealTemplateSlot, TraineeProfile } from '@/types/nutrition';
import {
  type MealClipboard,
  type MealMove,
  type MealMoveOutcome,
  type PasteResult,
  PASTE_ERROR_HE,
  buildMealMove,
  clipboardText,
  clipboardTitle,
  collectClipboardEntries,
  isMove,
  pasteIntoMeal,
  removePasted,
  restoreCutSources,
  sameMeal,
} from '@/lib/mealClipboard';
import { setFoodClipboard, useFoodClipboard, writeSystemClipboard } from '@/lib/foodClipboard';
import { haptic } from '@/lib/haptics';
import {
  WhatsAppContextMenu,
  anchorFromPointerEvent,
  type WhatsAppContextMenuAnchor,
  type WhatsAppContextMenuItem,
} from './chat/WhatsAppContextMenu';
import { GlassButton } from './ui/GlassButton';
import { showClipboardToast, showUndoToast } from './ui/undoToast';

export type SaveMealFn = (
  traineeId: string,
  date: string,
  mealSlotId: string,
  items: LoggedFoodItem[],
  photoDataUrl?: string,
  photoNote?: string,
  photoDataUrls?: string[],
  mealTime?: string,
  aiSuggestedExtras?: LoggedFoodItem[]
) => void | Promise<void>;

export type CompleteMealMoveFn = (move: MealMove) => Promise<MealMoveOutcome>;

const LONG_PRESS_MS = 480;

/**
 * Copy / cut / paste of a whole meal from its journal card: ⋮, long press or right click.
 * A paste here is saved at once (a journal card has no save button) and can be undone from the toast.
 */
export function useMealCardClipboard({
  trainee,
  date,
  onSaveMeal,
  onCompleteMealMove,
}: {
  trainee: TraineeProfile | null | undefined;
  date: string;
  onSaveMeal?: SaveMealFn;
  onCompleteMealMove?: CompleteMealMoveFn;
}) {
  const clip = useFoodClipboard();
  const [menu, setMenu] = useState<{ slot: MealTemplateSlot; anchor: WhatsAppContextMenuAnchor } | null>(null);
  const traineeRef = useRef(trainee);
  traineeRef.current = trainee;
  const busyRef = useRef(false);
  const pressRef = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const suppressClickUntilRef = useRef(0);

  const cancelPress = () => {
    if (pressRef.current) clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  };
  useEffect(() => cancelPress, []);
  useEffect(() => setMenu(null), [trainee?.id, date]);

  const mealAt = (day: string, slotId: string): LoggedMealEntry | undefined =>
    (traineeRef.current?.logs?.[day] as DailyLog | undefined)?.meals?.[slotId];

  const saveItems = async (day: string, slotId: string, items: LoggedFoodItem[], timeHint?: string) => {
    const m = mealAt(day, slotId);
    await onSaveMeal!(
      traineeRef.current!.id,
      day,
      slotId,
      items,
      m?.photoDataUrl,
      m?.photoNote,
      m?.photoDataUrls,
      m?.mealTime || timeHint,
      m?.aiSuggestedExtras
    );
  };

  const take = (slot: MealTemplateSlot, mode: 'copy' | 'cut') => {
    const t = traineeRef.current;
    const items = mealAt(date, slot.id)?.items || [];
    if (!t || items.length === 0) return;
    const entries = collectClipboardEntries(items, new Set(items.map((i) => i.id)));
    setFoodClipboard({
      mode,
      traineeId: t.id,
      title: items.length === 1 ? clipboardTitle(entries) : slot.name,
      entries,
      source: { traineeId: t.id, date, mealSlotId: slot.id },
    });
    writeSystemClipboard(clipboardText(items, `${slot.name} · ${date.split('-').reverse().join('.')}`));
    haptic('success');
    showClipboardToast(
      mode === 'cut' ? 'הארוחה נגזרה' : 'הארוחה הועתקה',
      mode === 'cut' ? `"${slot.name}" תוסר מכאן אחרי שתודבק בארוחה אחרת.` : `אפשר להדביק את "${slot.name}" בכל ארוחה.`
    );
  };

  const paste = async (slot: MealTemplateSlot) => {
    const t = traineeRef.current;
    if (!t || !clip || !onSaveMeal || busyRef.current) return;
    const res: PasteResult = pasteIntoMeal(mealAt(date, slot.id)?.items || [], clip, { traineeId: t.id });
    if (!res.ok) {
      notifications.show({ title: 'לא הודבק', message: PASTE_ERROR_HE[res.error], color: 'orange' });
      return;
    }
    busyRef.current = true;
    try {
      const target = { traineeId: t.id, date, mealSlotId: slot.id };
      const move = onCompleteMealMove ? buildMealMove(clip, target, res.pastedIds, res.items) : null;
      await saveItems(date, slot.id, res.items, slot.timeHint);
      const pastedClip: MealClipboard = { ...clip, mode: 'copy' };
      let sourceBefore: LoggedFoodItem[] = [];
      let moved = false;
      if (move && onCompleteMealMove) {
        sourceBefore = mealAt(move.source.date, move.source.mealSlotId)?.items || [];
        moved = (await onCompleteMealMove(move)) === 'moved';
      }
      if (clip.mode === 'cut') setFoodClipboard(pastedClip); // a cut is pasted once; from here on it is a copy
      haptic('success');
      showUndoToast({
        id: `paste-${date}-${slot.id}`,
        title: moved ? 'הועבר' : 'הודבק',
        message: `"${clip.title}" ${moved ? 'הועבר אל' : 'נוסף אל'} ${slot.name}.`,
        undoLabel: `בטל את ההדבקה אל ${slot.name}`,
        onUndo: () => void undo(t.id, slot, res.pastedIds, moved ? move : null, sourceBefore),
      });
    } catch {
      /* the save path already told the user */
    } finally {
      busyRef.current = false;
    }
  };

  const undo = async (
    traineeId: string,
    slot: MealTemplateSlot,
    pastedIds: string[][],
    move: MealMove | null,
    sourceBefore: LoggedFoodItem[]
  ) => {
    if (traineeRef.current?.id !== traineeId) {
      notifications.show({ title: 'לא בוטל', message: 'חזור למתאמן שבו הדבקת כדי להסיר את הפריט.', color: 'orange' });
      return;
    }
    try {
      // the source first: if the second save fails the food is in both meals, never in none
      if (move) {
        const cur = mealAt(move.source.date, move.source.mealSlotId)?.items || [];
        await saveItems(move.source.date, move.source.mealSlotId, restoreCutSources(cur, sourceBefore, move.refs));
      }
      await saveItems(date, slot.id, removePasted(mealAt(date, slot.id)?.items || [], pastedIds));
    } catch {
      /* the save path already told the user */
    }
  };

  const isCutFrom = (slotId: string): boolean =>
    clip?.mode === 'cut' && sameMeal(clip.source, { traineeId: trainee?.id || '', date, mealSlotId: slotId });

  const menuItems = (slot: MealTemplateSlot, readOnly: boolean): WhatsAppContextMenuItem[] => {
    const hasItems = (mealAt(date, slot.id)?.items || []).length > 0;
    const canEdit = Boolean(onSaveMeal) && !readOnly;
    return [
      {
        id: 'copy-meal',
        label: 'העתק ארוחה',
        icon: <Copy size={16} />,
        disabled: !hasItems,
        onSelect: () => take(slot, 'copy'),
      },
      {
        id: 'cut-meal',
        label: 'גזור ארוחה',
        icon: <Scissors size={16} />,
        disabled: !hasItems || !canEdit || !onCompleteMealMove,
        onSelect: () => take(slot, 'cut'),
      },
      {
        id: 'paste-meal',
        label: clip && clip.mode === 'cut' && isMove(clip, trainee?.id || '') ? 'הדבק (העברה לכאן)' : 'הדבק',
        icon: <ClipboardPaste size={16} />,
        disabled: !clip || !canEdit || isCutFrom(slot.id),
        onSelect: () => void paste(slot),
      },
    ];
  };

  const open = (slot: MealTemplateSlot, anchor: WhatsAppContextMenuAnchor) => setMenu({ slot, anchor });

  return {
    isCutFrom,
    /** Long press / right click on the whole card. The click that ends a long press is swallowed. */
    cardProps: (slot: MealTemplateSlot) => ({
      onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
        cancelPress();
        if (e.pointerType === 'mouse' || (e.target as HTMLElement).closest('input, textarea, select')) return;
        const { clientX: x, clientY: y } = e;
        pressRef.current = {
          x,
          y,
          timer: setTimeout(() => {
            pressRef.current = null;
            suppressClickUntilRef.current = Date.now() + 700;
            haptic('light');
            open(slot, { x, y });
          }, LONG_PRESS_MS),
        };
      },
      onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
        const p = pressRef.current;
        if (p && (Math.abs(e.clientX - p.x) > 10 || Math.abs(e.clientY - p.y) > 10)) cancelPress();
      },
      onPointerUp: () => {
        cancelPress();
        // counted from the release: a long hold must not turn into a tap that opens the meal
        if (suppressClickUntilRef.current) suppressClickUntilRef.current = Date.now() + 400;
      },
      onPointerCancel: cancelPress,
      onPointerLeave: cancelPress,
      onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
        if ((e.target as HTMLElement).closest('input, textarea, select')) return;
        e.preventDefault();
        cancelPress();
        open(slot, { x: e.clientX, y: e.clientY });
      },
      onClickCapture: (e: React.MouseEvent<HTMLElement>) => {
        const until = suppressClickUntilRef.current;
        suppressClickUntilRef.current = 0;
        if (Date.now() < until) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
    }),
    menuButton: (slot: MealTemplateSlot, size = 36) => (
      <GlassButton
        label={`אפשרויות העתקה והדבקה של ${slot.name}`}
        aria-haspopup="menu"
        size={size}
        onClick={(e) => {
          e.stopPropagation();
          open(slot, anchorFromPointerEvent(e));
        }}
      >
        <MoreVertical size={16} />
      </GlassButton>
    ),
    /** `readOnly`: a day closed for logging, where only copying is offered. */
    renderMenu: (readOnly: boolean) => (
      <WhatsAppContextMenu
        opened={Boolean(menu)}
        anchor={menu?.anchor}
        onClose={() => setMenu(null)}
        previewTitle={menu?.slot.name}
        items={menu ? menuItems(menu.slot, readOnly) : []}
      />
    ),
  };
}

export const CARD_PRESS_STYLE: React.CSSProperties = { WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' };
