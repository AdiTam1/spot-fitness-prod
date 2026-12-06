'use client';

import React, { useMemo, useRef, useState } from 'react';
import { Collapse, NumberInput, TextInput } from '@mantine/core';
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerUpLeft,
  Layers,
  MessageSquare,
  Minus,
  MoreVertical,
  Plus,
  RefreshCw,
  Trash2,
  Wand2,
} from 'lucide-react';
import { ItemTimePill } from './ui/ItemTimePill';
import { LoggedFoodItem, MealChatQuotedTarget } from '@/types/nutrition';
import {
  clampGrams,
  hasCompositeComponents,
  recalculateParentDish,
  resolveConfidenceLabelHe,
  applyManualMacroEdit,
  scaleCompositeDishByFactor,
  scaleLoggedItemToGrams,
  scaleSimpleFoodItemGrams,
  stripNestedComponents,
} from '@/lib/compositeDishes';
import { buildQuotedTargetFromItem } from '@/lib/mealChat';
import { parseOptionalDecimal } from '@/lib/numericInput';
import { hasPrepAlternative, swapPrepState } from '@/lib/prepState';
import {
  anchorFromPointerEvent,
  WhatsAppContextMenu,
  type WhatsAppContextMenuAnchor,
  type WhatsAppContextMenuItem,
} from './chat/WhatsAppContextMenu';
import { useIsNativeOrHomeScreenApp } from '@/lib/appEnvironment';

export interface ItemFieldDraft {
  grams?: string | number;
  calories?: string | number;
  protein?: string | number;
  carbs?: string | number;
  fat?: string | number;
}

interface CompositeDishRowProps {
  item: LoggedFoodItem;
  mealTimeFallback: string;
  selectionMode: boolean;
  selectedIds: Set<string>;
  onToggleSelectTop: (item: LoggedFoodItem) => void;
  onToggleSelectComponent: (parent: LoggedFoodItem, component: LoggedFoodItem) => void;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onUpdateItem: (nextItem: LoggedFoodItem) => void;
  onRemoveItem: (itemId: string) => void;
  onRequestAddIngredient?: (dishId: string) => void;
  canSyncBackPreset?: boolean;
  onSyncBackPreset?: (dish: LoggedFoodItem) => void;
  itemDraft?: ItemFieldDraft;
  onDraftChange?: (id: string, draft: ItemFieldDraft | null) => void;
  highlightedItemId?: string | null;
  onQuoteToChat?: (target: MealChatQuotedTarget) => void;
  onRequestEditWithAi?: (targetId: string) => void;
  onSaveAsSavedMeal?: (targetId: string) => void;
}

/** Shows the serving state the AI chose and swaps to the other one (e.g. מבושל <-> יבש) with one tap. */
function PrepStateToggle({ item, onSwap }: { item: LoggedFoodItem; onSwap: (next: LoggedFoodItem) => void }) {
  if (!hasPrepAlternative(item)) return null;
  return (
    <button
      type="button"
      data-no-swipe="true"
      aria-label={`החלף מצב ${item.name} מ${item.prepState} ל${item.prepAlternative.stateLabel}`}
      onClick={(e) => {
        e.stopPropagation();
        onSwap(swapPrepState(item));
      }}
      className="glass"
      style={{
        height: 26,
        padding: '0 9px',
        borderRadius: 999,
        fontSize: 11.5,
        fontWeight: 700,
        color: 'var(--accent)',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        cursor: 'pointer',
      }}
    >
      <RefreshCw size={11} />
      <span>
        {item.prepState} · החלף ל{item.prepAlternative.stateLabel}
      </span>
    </button>
  );
}

function CheckboxPill({
  checked,
  indeterminate,
  ariaLabel,
  onClick,
}: {
  checked: boolean;
  indeterminate?: boolean;
  ariaLabel: string;
  onClick: (e: React.MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      data-no-swipe="true"
      role="checkbox"
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-label={ariaLabel}
      onClick={onClick}
      style={{
        width: 24,
        height: 24,
        borderRadius: 8,
        border: `1.5px solid ${checked || indeterminate ? 'var(--accent)' : 'var(--line-2)'}`,
        background: checked || indeterminate ? 'var(--accent)' : 'transparent',
        color: 'var(--on-accent)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        cursor: 'pointer',
      }}
    >
      {indeterminate ? (
        <Minus size={14} strokeWidth={2.8} />
      ) : checked ? (
        <Check size={14} strokeWidth={2.8} />
      ) : null}
    </button>
  );
}

export function CompositeDishRow({
  item,
  mealTimeFallback,
  selectionMode,
  selectedIds,
  onToggleSelectTop,
  onToggleSelectComponent,
  isExpanded,
  onToggleExpand,
  onUpdateItem,
  onRemoveItem,
  onRequestAddIngredient,
  canSyncBackPreset,
  onSyncBackPreset,
  itemDraft,
  onDraftChange,
  highlightedItemId,
  onQuoteToChat,
  onRequestEditWithAi,
  onSaveAsSavedMeal,
}: CompositeDishRowProps) {
  const hideMenuDots = useIsNativeOrHomeScreenApp();
  const isComposite = hasCompositeComponents(item);
  const [compEditingId, setCompEditingId] = useState<string | null>(null);
  const [compDrafts, setCompDrafts] = useState<Record<string, ItemFieldDraft>>({});
  const [swipeOffsets, setSwipeOffsets] = useState<Record<string, number>>({});
  const [contextTarget, setContextTarget] = useState<{
    target: LoggedFoodItem;
    parent?: LoggedFoodItem;
    anchor?: WhatsAppContextMenuAnchor;
  } | null>(null);

  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextTapUntilRef = useRef<number>(0);
  const gestureRef = useRef<{
    rowKey: string;
    target: LoggedFoodItem;
    parent?: LoggedFoodItem;
    pointerId: number;
    startX: number;
    startY: number;
    lockedAxis: 'x' | 'y' | null;
    triggeredReply: boolean;
  } | null>(null);

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const makeRowGestureProps = (
    rowKey: string,
    target: LoggedFoodItem,
    parent?: LoggedFoodItem
  ) => ({
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if (parent) e.stopPropagation();
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const el = e.target;
      if (
        el instanceof HTMLElement &&
        el.closest('input, textarea, select, [data-no-swipe="true"]')
      ) {
        return;
      }
      const winW = typeof window !== 'undefined' ? window.innerWidth : 400;
      const nearEdge = e.clientX < 24 || e.clientX > winW - 24;
      const startX = e.clientX;
      const startY = e.clientY;
      gestureRef.current = {
        rowKey,
        target,
        parent,
        pointerId: e.pointerId,
        startX,
        startY,
        lockedAxis: nearEdge ? 'y' : null,
        triggeredReply: false,
      };
      cancelLongPress();
      if (e.pointerType !== 'mouse') {
        longPressTimerRef.current = setTimeout(() => {
          if (gestureRef.current && gestureRef.current.rowKey === rowKey) {
            gestureRef.current.lockedAxis = 'y';
            suppressNextTapUntilRef.current = Date.now() + 450;
            setContextTarget({ target, parent, anchor: { x: startX, y: startY } });
          }
        }, 480);
      }
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      const g = gestureRef.current;
      if (!g || g.pointerId !== e.pointerId || g.rowKey !== rowKey) return;
      if (parent) e.stopPropagation();
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) cancelLongPress();
      if (!g.lockedAxis) {
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) {
          g.lockedAxis = 'y';
          return;
        }
        if (onQuoteToChat && Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.5) {
          g.lockedAxis = 'x';
          suppressNextTapUntilRef.current = Date.now() + 450;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // ignore
          }
        }
      }
      if (g.lockedAxis === 'x') {
        suppressNextTapUntilRef.current = Date.now() + 450;
        const clamped = Math.max(-56, Math.min(56, dx));
        setSwipeOffsets((prev) => ({ ...prev, [rowKey]: clamped }));
        if (Math.abs(clamped) >= 42) g.triggeredReply = true;
      }
    },
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => {
      cancelLongPress();
      const g = gestureRef.current;
      if (!g || g.pointerId !== e.pointerId || g.rowKey !== rowKey) return;
      if (parent) e.stopPropagation();
      if (g.lockedAxis === 'x') {
        suppressNextTapUntilRef.current = Date.now() + 400;
      }
      gestureRef.current = null;
      setSwipeOffsets((prev) => {
        if (!(rowKey in prev)) return prev;
        const next = { ...prev };
        delete next[rowKey];
        return next;
      });
      if (g.triggeredReply && onQuoteToChat) {
        onQuoteToChat(buildQuotedTargetFromItem(g.target, g.parent));
      }
    },
    onPointerCancel: (e: React.PointerEvent<HTMLDivElement>) => {
      cancelLongPress();
      const g = gestureRef.current;
      if (!g || g.pointerId !== e.pointerId || g.rowKey !== rowKey) return;
      gestureRef.current = null;
      setSwipeOffsets((prev) => {
        if (!(rowKey in prev)) return prev;
        const next = { ...prev };
        delete next[rowKey];
        return next;
      });
    },
    onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => {
      if (parent) e.stopPropagation();
      e.preventDefault();
      setContextTarget({ target, parent, anchor: { x: e.clientX, y: e.clientY } });
    },
  });

  const contextMenuItems = useMemo<WhatsAppContextMenuItem[]>(() => {
    if (!contextTarget) return [];
    const { target, parent } = contextTarget;
    const out: WhatsAppContextMenuItem[] = [];
    if (onQuoteToChat) {
      out.push({
        id: 'quote-chat',
        label: 'הגב בצ׳אט',
        icon: <MessageSquare size={16} />,
        onSelect: () => onQuoteToChat(buildQuotedTargetFromItem(target, parent)),
      });
    }
    if (onRequestEditWithAi) {
      out.push({
        id: 'ai-edit',
        label: 'תקן עם AI',
        icon: <Wand2 size={16} />,
        onSelect: () => onRequestEditWithAi(target.id),
      });
    }
    if (onSaveAsSavedMeal) {
      out.push({
        id: 'save-as-meal',
        label: 'שמירה כארוחה',
        icon: <Bookmark size={16} />,
        onSelect: () => onSaveAsSavedMeal(target.id),
      });
    }
    out.push({
      id: 'copy-name',
      label: 'העתק',
      icon: <Copy size={16} />,
      onSelect: () => {
        const line = `${target.name} (${Math.round(target.grams)}g · ${Math.round(target.macros.calories)} קק״ל)`;
        void navigator.clipboard?.writeText(line);
      },
    });
    out.push({
      id: 'delete-target',
      label: parent ? 'הסר מרכיב מהמנה' : 'מחק מהארוחה',
      icon: <Trash2 size={16} />,
      danger: true,
      onSelect: () => {
        if (parent && isComposite) {
          const remaining = item.components!.filter((c) => c.id !== target.id);
          if (remaining.length === 0) {
            onRemoveItem(item.id);
          } else {
            onUpdateItem(recalculateParentDish({ ...item, components: remaining }));
          }
        } else {
          onRemoveItem(target.id);
        }
      },
    });
    return out;
  }, [
    contextTarget,
    isComposite,
    item,
    onQuoteToChat,
    onRemoveItem,
    onRequestEditWithAi,
    onSaveAsSavedMeal,
    onUpdateItem,
  ]);

  // Finer steps for small amounts (a flat 10 g is +50% on a 20 g item); exact values are typed in the grams field.
  const stepForGrams = (g: number) => (g < 30 ? 1 : g < 100 ? 5 : 10);

  // Whole-dish grams typing rescales from the dish as it was when the field got focus. Rescaling
  // the already-rescaled dish on every keystroke ("1", "12", "120") would compound the 0.1 g
  // rounding/minimum of each ingredient and permanently skew the proportions.
  const dishGramsBaseline = useRef<LoggedFoodItem | null>(null);

  const applySimpleMacroChange = (
    target: LoggedFoodItem,
    field: 'calories' | 'protein' | 'carbs' | 'fat',
    val: string | number,
    isChildComponent: boolean
  ) => {
    const updater = isChildComponent
      ? (nextDraft: ItemFieldDraft) =>
          setCompDrafts((prev) => ({
            ...prev,
            [target.id]: { ...(prev[target.id] || {}), ...nextDraft },
          }))
      : (nextDraft: ItemFieldDraft) =>
          onDraftChange?.(target.id, { ...(itemDraft || {}), ...nextDraft });

    updater({ [field]: val });
    const parsed = parseOptionalDecimal(val);
    if (parsed === undefined || parsed < 0) return;

    const normalized =
      field === 'calories' ? Math.round(parsed) : Math.round(parsed * 10) / 10;
    if (normalized === target.macros[field]) return;
    const nextTarget: LoggedFoodItem = applyManualMacroEdit(target, field, normalized);

    if (isChildComponent && isComposite) {
      const nextComps = item.components!.map((c) =>
        c.id === target.id ? nextTarget : c
      );
      onUpdateItem(recalculateParentDish({ ...item, components: nextComps }));
    } else {
      onUpdateItem(nextTarget);
    }
  };

  const applyComponentGramsChange = (
    comp: LoggedFoodItem,
    val: string | number
  ) => {
    setCompDrafts((prev) => ({
      ...prev,
      [comp.id]: { ...(prev[comp.id] || {}), grams: val },
    }));
    const parsed = parseOptionalDecimal(val);
    if (parsed === undefined || parsed <= 0) return;

    const clamped = clampGrams(parsed, comp.grams);
    if (Math.round(clamped * 10) === Math.round(comp.grams * 10)) return;

    const scaled = scaleSimpleFoodItemGrams(
      { ...comp, inputConfidence: 'reported' },
      clamped
    );
    const nextComps = item.components!.map((c) =>
      c.id === comp.id ? stripNestedComponents(scaled) : c
    );
    onUpdateItem(recalculateParentDish({ ...item, components: nextComps }));
  };

  // חישוב מצב Checkbox להורה + מרכיבים
  const isParentDirectSelected = selectedIds.has(item.id);
  const selectedChildrenCount = isComposite
    ? item.components!.filter((c) => isParentDirectSelected || selectedIds.has(c.id))
        .length
    : 0;
  const isParentFullySelected = isComposite
    ? isParentDirectSelected ||
      (item.components!.length > 0 &&
        selectedChildrenCount === item.components!.length)
    : isParentDirectSelected;
  const isParentIndeterminate =
    isComposite && !isParentFullySelected && selectedChildrenCount > 0;

  const confidenceBadge = resolveConfidenceLabelHe(item.inputConfidence);
  const topStep = stepForGrams(item.grams);

  const applyTopItemScale = (factor: number) => {
    onDraftChange?.(item.id, null);
    onUpdateItem(scaleCompositeDishByFactor(item, factor));
  };

  const renderScaleControls = (label: string, extraRight?: React.ReactNode) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 12, color: 'var(--text-2)', fontWeight: 600 }}>
        {label}
      </span>
      {[
        { label: '0.5×', f: 0.5 },
        { label: '1.5×', f: 1.5 },
        { label: '2×', f: 2 },
      ].map((sc) => (
        <button
          key={sc.label}
          type="button"
          onClick={() => applyTopItemScale(sc.f)}
          className="glass"
          style={{
            height: 28,
            padding: '0 9px',
            borderRadius: 999,
            fontSize: 12,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          {sc.label}
        </button>
      ))}
      <CustomDishScaleInput onApply={applyTopItemScale} />
      {extraRight}
    </div>
  );

  const topSwipeOffset = swipeOffsets[item.id] || 0;
  const isTopHighlighted = highlightedItemId === item.id;

  return (
    <div
      id={`spot-meal-item-${item.id}`}
      style={{
        borderBottom: '1px solid var(--line)',
        padding: '10px 2px',
        position: 'relative',
        overflowX: 'clip',
        borderRadius: isTopHighlighted ? 14 : undefined,
        background: isTopHighlighted ? 'rgba(214, 125, 9, 0.12)' : undefined,
        boxShadow: isTopHighlighted ? '0 0 0 1.5px var(--accent)' : undefined,
        transition: 'background 260ms ease, box-shadow 260ms ease',
      }}
    >
      {Math.abs(topSwipeOffset) > 10 && (
        <div
          aria-hidden
          style={{
            position: 'absolute',
            top: 22,
            ...(topSwipeOffset > 0 ? { left: 6 } : { right: 6 }),
            color: 'var(--accent)',
            opacity: Math.min(1, Math.abs(topSwipeOffset) / 42),
            pointerEvents: 'none',
          }}
        >
          <CornerUpLeft size={16} />
        </div>
      )}
      {/* שורה ראשית: כותרת מנה/פריט + סכום מאקרו + פס ג׳ */}
      <div
        {...makeRowGestureProps(item.id, item)}
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
          transform: topSwipeOffset !== 0 ? `translateX(${topSwipeOffset}px)` : undefined,
          transition: topSwipeOffset !== 0 ? 'none' : 'transform 160ms ease',
          touchAction: 'pan-y',
          WebkitTouchCallout: 'none',
          userSelect: 'none',
        }}
      >
        {selectionMode && (
          <CheckboxPill
            checked={isParentFullySelected}
            indeterminate={isParentIndeterminate}
            ariaLabel={`בחר ${item.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelectTop(item);
            }}
          />
        )}

        <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <button
            type="button"
            aria-label={isExpanded ? `סגור ${item.name}` : `פתח ${item.name}`}
            aria-expanded={isExpanded}
            onClick={() => {
              if (Date.now() < suppressNextTapUntilRef.current) return;
              onToggleExpand();
            }}
            style={{
              minWidth: 0,
              background: 'transparent',
              border: 0,
              padding: 0,
              textAlign: 'start',
              color: 'inherit',
              fontFamily: 'inherit',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
            }}
          >
            <span style={{ fontSize: 16, fontWeight: 700 }}>{item.name}</span>
            {isComposite && (
              <span
                style={{
                  fontSize: 11.5,
                  fontWeight: 700,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: 'var(--surface-2)',
                  border: '1px solid var(--line)',
                  color: 'var(--text-2)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <Layers size={11} />
                <span>{item.components!.length} מרכיבים</span>
                {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </span>
            )}
            {item.recipeYieldGrams && item.recipeYieldGrams > 0 && (
              <span
                className="num-mono"
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: 'rgba(56, 189, 248, 0.14)',
                  color: 'var(--info-text)',
                }}
              >
                סיר {Math.round(item.recipeYieldGrams)}g
              </span>
            )}
            {item.coachBadge && (
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 800,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background:
                    item.coachBadge === 'new'
                      ? 'rgba(34, 197, 94, 0.16)'
                      : 'var(--sel-bg)',
                  color:
                    item.coachBadge === 'new'
                      ? 'var(--ok-text)'
                      : 'var(--sel-text)',
                  border:
                    item.coachBadge === 'new'
                      ? '1px solid rgba(34, 197, 94, 0.38)'
                      : '1px solid var(--sel-border)',
                }}
              >
                {item.coachBadge === 'new' ? 'חדש מהמאמן' : 'נערך ע״י המאמן'}
              </span>
            )}
            {!isComposite && confidenceBadge === 'הערכת AI' && (
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  padding: '1px 6px',
                  borderRadius: 999,
                  background: 'rgba(245, 158, 11, 0.14)',
                  color: 'var(--warn-text)',
                }}
              >
                הערכת AI
              </span>
            )}
          </button>

          <div
            onClick={() => {
              if (Date.now() < suppressNextTapUntilRef.current) return;
              onToggleExpand();
            }}
            style={{
              fontSize: 12.5,
              color: 'var(--text-2)',
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 6,
              cursor: 'pointer',
            }}
          >
            <span>
              <bdi dir="ltr" className="num-mono ltr-num" style={{ fontWeight: 700, color: 'var(--text)' }}>
                {item.macros.calories}
              </bdi>{' '}
              קק״ל
            </span>
            <span>· ח׳ {item.macros.protein}g · פ׳ {item.macros.carbs}g · ש׳ {item.macros.fat}g</span>
            {item.isAiFallback ? ' · לא AI' : item.aiEngine && !isComposite ? ' · AI' : ''}
            {item.itemTime ? ` · ${item.itemTime}` : ''}
            {item.coachBadge === 'edited' && item.coachPrevSummary
              ? ` · קודם: ${item.coachPrevSummary}`
              : ''}
          </div>
          {!isComposite && (
            <div>
              <PrepStateToggle
                item={item}
                onSwap={(next) => {
                  onDraftChange?.(item.id, null);
                  onUpdateItem(next);
                }}
              />
            </div>
          )}
        </div>

        {/* סטפר מהיר (- / +) שעובד גם על מנה שלמה בפרופורציה! */}
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 2,
            padding: 3,
            borderRadius: 999,
            background: 'var(--surface-2)',
            flex: 'none',
          }}
        >
          <button
            type="button"
            data-no-swipe="true"
            aria-label={`הפחת כמות ${item.name}`}
            data-haptic="light"
            onClick={() => {
              onDraftChange?.(item.id, null);
              onUpdateItem(
                scaleLoggedItemToGrams(
                  item,
                  clampGrams(item.grams - topStep, 0.5)
                )
              );
            }}
            style={{
              width: 38,
              height: 36,
              borderRadius: 999,
              border: 0,
              background: 'transparent',
              color: 'var(--text-2)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <Minus size={15} strokeWidth={2.2} />
          </button>
          <bdi
            dir="ltr"
            className="num-mono ltr-num"
            style={{ minWidth: 52, textAlign: 'center', fontSize: 13.5, fontWeight: 600 }}
          >
            {item.grams % 1 === 0 ? Math.round(item.grams) : item.grams} ג׳
          </bdi>
          <button
            type="button"
            data-no-swipe="true"
            aria-label={`הוסף כמות ${item.name}`}
            data-haptic="light"
            onClick={() => {
              onDraftChange?.(item.id, null);
              onUpdateItem(
                scaleLoggedItemToGrams(
                  item,
                  clampGrams(item.grams + topStep, item.grams)
                )
              );
            }}
            style={{
              width: 38,
              height: 36,
              borderRadius: 999,
              border: 0,
              background: 'transparent',
              color: 'var(--text)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <Plus size={15} strokeWidth={2.2} />
          </button>
        </span>
        {!hideMenuDots && (onQuoteToChat || onRequestEditWithAi) && !selectionMode && (
          <button
            type="button"
            data-no-swipe="true"
            aria-label={`אפשרויות עבור ${item.name}`}
            onClick={(e) => {
              e.stopPropagation();
              setContextTarget({ target: item, anchor: anchorFromPointerEvent(e) });
            }}
            style={{
              width: 30,
              height: 36,
              border: 0,
              borderRadius: 999,
              background: 'transparent',
              color: 'var(--text-3)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              flex: 'none',
            }}
          >
            <MoreVertical size={15} />
          </button>
        )}
      </div>

      {/* תצוגת עריכה מורחבת: מנה מורכבת או פריט רגיל */}
      <Collapse in={isExpanded}>
        {isComposite ? (
          <div
            style={{
              marginTop: 10,
              padding: 10,
              borderRadius: 16,
              background: 'var(--surface-2)',
              border: '1px solid var(--line)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            {/* כותרת ניהול המנה: שינוי שם, שעה, Scale מהיר למנה כולה */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) auto',
                gap: 8,
                alignItems: 'end',
              }}
            >
              <TextInput
                size="xs"
                label="שם המנה"
                value={item.name}
                onChange={(e) => {
                  const nextName = e.currentTarget.value;
                  if (nextName === item.name) return;
                  onUpdateItem({ ...item, name: nextName });
                }}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text)' }}>
                  שעה למנה
                </span>
                <ItemTimePill
                  value={item.itemTime}
                  fallbackTime={mealTimeFallback}
                  placeholderLabel={mealTimeFallback}
                  ariaLabel={`שעה עבור ${item.name}`}
                  clearAriaLabel={`אפס שעה עבור ${item.name}`}
                  height={52}
                  onChange={(val) => {
                    const clean =
                      !item.itemTime && val === mealTimeFallback ? undefined : val || undefined;
                    if ((clean || '') === (item.itemTime || '')) return;
                    onUpdateItem({ ...item, itemTime: clean });
                  }}
                />
              </div>
            </div>

            {/* גרמים למנה כולה: הקלדה ישירה (במקום רק +/- ו-x0.5/x2) */}
            <NumberInput
              size="xs"
              label="גרם (כל המנה)"
              placeholder="100"
              value={itemDraft?.grams !== undefined ? itemDraft.grams : item.grams}
              min={0.1}
              max={10000}
              decimalScale={1}
              clampBehavior="none"
              onFocus={() => {
                dishGramsBaseline.current = item;
              }}
              onBlur={() => {
                dishGramsBaseline.current = null;
                if (itemDraft?.grams === undefined) return;
                const { grams: _g, ...rest } = itemDraft;
                void _g;
                onDraftChange?.(item.id, Object.keys(rest).length ? rest : null);
              }}
              onChange={(val) => {
                onDraftChange?.(item.id, { ...(itemDraft || {}), grams: val });
                const parsed = parseOptionalDecimal(val);
                if (parsed === undefined || parsed <= 0) return;
                const base = dishGramsBaseline.current ?? item;
                const target = clampGrams(parsed, base.grams);
                if (Math.round(target * 10) === Math.round(item.grams * 10)) return;
                onUpdateItem(scaleLoggedItemToGrams(base, target));
              }}
            />

            {/* סקיילינג לכל המנה בלחיצה + עדכון Preset אם שונתה */}
            {renderScaleControls(
              'הכפל / הקטן מנה:',
              canSyncBackPreset && onSyncBackPreset ? (
                <button
                  type="button"
                  onClick={() => onSyncBackPreset(item)}
                  className="glass"
                  style={{
                    height: 28,
                    padding: '0 10px',
                    borderRadius: 999,
                    fontSize: 11.5,
                    fontWeight: 700,
                    color: 'var(--accent)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    cursor: 'pointer',
                  }}
                >
                  <RefreshCw size={11} />
                  <span>עדכן &quot;{item.name}&quot; בספרייה</span>
                </button>
              ) : undefined
            )}

            {/* רשימת מרכיבי המנה (רמה 3) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {item.components!.map((comp) => {
                const isCompSelected =
                  isParentDirectSelected || selectedIds.has(comp.id);
                const isCompEditing = compEditingId === comp.id;
                const cDraft = compDrafts[comp.id];
                const cConf = resolveConfidenceLabelHe(comp.inputConfidence);
                const cStep = stepForGrams(comp.grams);
                const compSwipeOffset = swipeOffsets[comp.id] || 0;
                const isCompHighlighted = highlightedItemId === comp.id;

                return (
                  <div
                    key={comp.id}
                    id={`spot-meal-item-${comp.id}`}
                    style={{
                      position: 'relative',
                      overflowX: 'clip',
                      padding: '8px 10px',
                      borderRadius: 12,
                      background: isCompHighlighted
                        ? 'rgba(214, 125, 9, 0.14)'
                        : 'var(--card)',
                      border: isCompHighlighted
                        ? '1.5px solid var(--accent)'
                        : '1px solid var(--line)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      transition: 'background 260ms ease, border-color 260ms ease',
                    }}
                  >
                    {Math.abs(compSwipeOffset) > 10 && (
                      <div
                        aria-hidden
                        style={{
                          position: 'absolute',
                          top: 14,
                          ...(compSwipeOffset > 0 ? { left: 6 } : { right: 6 }),
                          color: 'var(--accent)',
                          opacity: Math.min(1, Math.abs(compSwipeOffset) / 42),
                          pointerEvents: 'none',
                        }}
                      >
                        <CornerUpLeft size={14} />
                      </div>
                    )}
                    <div
                      {...makeRowGestureProps(comp.id, comp, item)}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        transform:
                          compSwipeOffset !== 0
                            ? `translateX(${compSwipeOffset}px)`
                            : undefined,
                        transition: compSwipeOffset !== 0 ? 'none' : 'transform 160ms ease',
                        touchAction: 'pan-y',
                        WebkitTouchCallout: 'none',
                        userSelect: 'none',
                      }}
                    >
                      {selectionMode && (
                        <CheckboxPill
                          checked={isCompSelected}
                          ariaLabel={`בחר מרכיב ${comp.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleSelectComponent(item, comp);
                          }}
                        />
                      )}

                      <div
                        onClick={() => {
                          if (Date.now() < suppressNextTapUntilRef.current) return;
                          setCompEditingId(isCompEditing ? null : comp.id);
                        }}
                        style={{ minWidth: 0, flex: 1, cursor: 'pointer' }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13.5, fontWeight: 700 }}>
                            {comp.name}
                          </span>
                          {comp.componentRole === 'cooking-oil' && (
                            <span
                              style={{
                                fontSize: 10.5,
                                fontWeight: 700,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: 'rgba(245, 158, 11, 0.16)',
                                color: 'var(--warn-text)',
                              }}
                            >
                              שמן
                            </span>
                          )}
                          {comp.componentRole === 'spice-group' && (
                            <span
                              style={{
                                fontSize: 10.5,
                                fontWeight: 700,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: 'var(--surface-2)',
                                color: 'var(--text-2)',
                              }}
                            >
                              תבלינים מאוחדים
                            </span>
                          )}
                          {cConf === 'הערכת AI' && comp.componentRole !== 'cooking-oil' && (
                            <span
                              style={{
                                fontSize: 10.5,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: 'rgba(245, 158, 11, 0.12)',
                                color: 'var(--warn-text)',
                              }}
                            >
                              הערכת AI
                            </span>
                          )}
                          <PrepStateToggle
                            item={comp}
                            onSwap={(next) => {
                              setCompDrafts((prev) => {
                                const rest = { ...prev };
                                delete rest[comp.id];
                                return rest;
                              });
                              onUpdateItem(
                                recalculateParentDish({
                                  ...item,
                                  components: item.components!.map((c) =>
                                    c.id === comp.id ? stripNestedComponents(next) : c
                                  ),
                                })
                              );
                            }}
                          />
                        </div>
                        {comp.spiceDetails && comp.spiceDetails.length > 0 && (
                          <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                            זוהו: {comp.spiceDetails.join(', ')}
                          </div>
                        )}
                        <div className="num-mono" style={{ fontSize: 12, color: 'var(--text-2)' }}>
                          {comp.macros.calories} קק״ל · ח׳ {comp.macros.protein}g · פ׳{' '}
                          {comp.macros.carbs}g · ש׳ {comp.macros.fat}g
                        </div>
                      </div>

                      {/* סטפר למרכיב */}
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 1,
                          padding: 2,
                          borderRadius: 999,
                          background: 'var(--surface-2)',
                          flexShrink: 0,
                        }}
                      >
                        <button
                          type="button"
                          data-no-swipe="true"
                          aria-label={`הפחת ${comp.name}`}
            data-haptic="light"
                          onClick={() => {
                            const nextG = clampGrams(comp.grams - cStep, 0.5);
                            const scaled = scaleSimpleFoodItemGrams(
                              { ...comp, inputConfidence: 'reported' },
                              nextG
                            );
                            onUpdateItem(
                              recalculateParentDish({
                                ...item,
                                components: item.components!.map((c) =>
                                  c.id === comp.id ? stripNestedComponents(scaled) : c
                                ),
                              })
                            );
                          }}
                          style={{
                            width: 30,
                            height: 28,
                            borderRadius: 999,
                            border: 0,
                            background: 'transparent',
                            color: 'var(--text-2)',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          <Minus size={13} />
                        </button>
                        <bdi
                          dir="ltr"
                          className="num-mono ltr-num"
                          style={{ minWidth: 42, textAlign: 'center', fontSize: 12.5, fontWeight: 700 }}
                        >
                          {comp.grams % 1 === 0 ? Math.round(comp.grams) : comp.grams}g
                        </bdi>
                        <button
                          type="button"
                          data-no-swipe="true"
                          aria-label={`הוסף ${comp.name}`}
            data-haptic="light"
                          onClick={() => {
                            const nextG = clampGrams(comp.grams + cStep, comp.grams);
                            const scaled = scaleSimpleFoodItemGrams(
                              { ...comp, inputConfidence: 'reported' },
                              nextG
                            );
                            onUpdateItem(
                              recalculateParentDish({
                                ...item,
                                components: item.components!.map((c) =>
                                  c.id === comp.id ? stripNestedComponents(scaled) : c
                                ),
                              })
                            );
                          }}
                          style={{
                            width: 30,
                            height: 28,
                            borderRadius: 999,
                            border: 0,
                            background: 'transparent',
                            color: 'var(--text)',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          <Plus size={13} />
                        </button>
                      </span>
                      {!hideMenuDots && (onQuoteToChat || onRequestEditWithAi) && !selectionMode && (
                        <button
                          type="button"
                          data-no-swipe="true"
                          aria-label={`אפשרויות עבור ${comp.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setContextTarget({
                              target: comp,
                              parent: item,
                              anchor: anchorFromPointerEvent(e),
                            });
                          }}
                          style={{
                            width: 26,
                            height: 28,
                            border: 0,
                            borderRadius: 999,
                            background: 'transparent',
                            color: 'var(--text-3)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: 'pointer',
                            flexShrink: 0,
                          }}
                        >
                          <MoreVertical size={13} />
                        </button>
                      )}
                    </div>

                    <Collapse in={isCompEditing}>
                      <div
                        style={{
                          paddingTop: 6,
                          borderTop: '1px solid var(--line)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <TextInput
                          size="xs"
                          label="שם המרכיב"
                          value={comp.name}
                          onChange={(e) => {
                            const name = e.currentTarget.value;
                            onUpdateItem(
                              recalculateParentDish({
                                ...item,
                                components: item.components!.map((c) =>
                                  c.id === comp.id ? { ...c, name } : c
                                ),
                              })
                            );
                          }}
                        />
                        <div className="spot-macro-5-grid">
                          <NumberInput
                            size="xs"
                            label="גרם"
                            value={cDraft?.grams !== undefined ? cDraft.grams : comp.grams}
                            min={0.1}
                            max={10000}
                            decimalScale={1}
                            step={0.5}
                            clampBehavior="none"
                            onChange={(val) => applyComponentGramsChange(comp, val)}
                          />
                          <NumberInput
                            size="xs"
                            label="קק״ל"
                            value={cDraft?.calories !== undefined ? cDraft.calories : comp.macros.calories}
                            min={0}
                            clampBehavior="none"
                            onChange={(val) => applySimpleMacroChange(comp, 'calories', val, true)}
                          />
                          <NumberInput
                            size="xs"
                            label="חלבון"
                            value={cDraft?.protein !== undefined ? cDraft.protein : comp.macros.protein}
                            min={0}
                            decimalScale={1}
                            clampBehavior="none"
                            onChange={(val) => applySimpleMacroChange(comp, 'protein', val, true)}
                          />
                          <NumberInput
                            size="xs"
                            label="פחמימה"
                            value={cDraft?.carbs !== undefined ? cDraft.carbs : comp.macros.carbs}
                            min={0}
                            decimalScale={1}
                            clampBehavior="none"
                            onChange={(val) => applySimpleMacroChange(comp, 'carbs', val, true)}
                          />
                          <NumberInput
                            size="xs"
                            label="שומן"
                            value={cDraft?.fat !== undefined ? cDraft.fat : comp.macros.fat}
                            min={0}
                            decimalScale={1}
                            clampBehavior="none"
                            onChange={(val) => applySimpleMacroChange(comp, 'fat', val, true)}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            const remaining = item.components!.filter((c) => c.id !== comp.id);
                            if (remaining.length === 0) {
                              onRemoveItem(item.id);
                            } else {
                              onUpdateItem(
                                recalculateParentDish({ ...item, components: remaining })
                              );
                            }
                          }}
                          style={{
                            alignSelf: 'flex-start',
                            background: 'transparent',
                            border: 0,
                            padding: '4px 0',
                            color: 'var(--danger-text)',
                            fontSize: 12.5,
                            fontWeight: 700,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            cursor: 'pointer',
                          }}
                        >
                          <Trash2 size={13} />
                          <span>הסר מרכיב מהמנה</span>
                        </button>
                      </div>
                    </Collapse>
                  </div>
                );
              })}
            </div>

            {/* כפתורי פעולה תחתונים בתוך המנה */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              {onRequestAddIngredient && (
                <button
                  type="button"
                  onClick={() => onRequestAddIngredient(item.id)}
                  className="btn-surface"
                  style={{
                    height: 34,
                    padding: '0 12px',
                    borderRadius: 999,
                    fontSize: 12.5,
                    fontWeight: 700,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    cursor: 'pointer',
                  }}
                >
                  <Plus size={13} />
                  <span>הוסף מרכיב למנה</span>
                </button>
              )}
              <button
                type="button"
                aria-label={`הסר ${item.name}`}
                onClick={() => onRemoveItem(item.id)}
                style={{
                  background: 'transparent',
                  border: 0,
                  padding: '4px 0',
                  color: 'var(--danger-text)',
                  fontFamily: 'inherit',
                  fontSize: 13,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  cursor: 'pointer',
                }}
              >
                <Trash2 size={14} />
                <span>הסר מנה שלמה</span>
              </button>
            </div>
          </div>
        ) : (
          /* פריט רגיל (שטוח) */
          <div
            style={{
              marginTop: 10,
              paddingTop: 10,
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) auto',
                gap: 8,
                alignItems: 'end',
              }}
            >
              <TextInput
                size="xs"
                label="שם המרכיב"
                value={item.name}
                onChange={(e) => onUpdateItem({ ...item, name: e.currentTarget.value })}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text)' }}>
                  שעה למנה
                </span>
                <ItemTimePill
                  value={item.itemTime}
                  fallbackTime={mealTimeFallback}
                  placeholderLabel={mealTimeFallback}
                  ariaLabel={`שעה עבור ${item.name}`}
                  clearAriaLabel={`אפס שעה עבור ${item.name}`}
                  height={52}
                  onChange={(val) => {
                    const clean =
                      !item.itemTime && val === mealTimeFallback ? undefined : val || undefined;
                    if ((clean || '') === (item.itemTime || '')) return;
                    onUpdateItem({ ...item, itemTime: clean });
                  }}
                />
              </div>
            </div>
            {renderScaleControls('הכפל / הקטן פריט:')}
            <div className="spot-macro-5-grid">
              <NumberInput
                size="xs"
                label="גרם"
                placeholder="100"
                value={itemDraft?.grams !== undefined ? itemDraft.grams : item.grams}
                min={0.1}
                max={10000}
                decimalScale={1}
                step={0.5}
                clampBehavior="none"
                onChange={(val) => {
                  onDraftChange?.(item.id, { ...(itemDraft || {}), grams: val });
                  const parsed = parseOptionalDecimal(val);
                  if (parsed !== undefined && parsed > 0) {
                    const clamped = clampGrams(parsed, item.grams);
                    if (Math.round(clamped * 10) === Math.round(item.grams * 10)) {
                      return;
                    }
                    const scaled = scaleSimpleFoodItemGrams(
                      { ...item, inputConfidence: 'reported' },
                      clamped
                    );
                    onUpdateItem(scaled);
                  }
                }}
              />
              <NumberInput
                size="xs"
                label="קק״ל"
                placeholder="0"
                value={itemDraft?.calories !== undefined ? itemDraft.calories : item.macros.calories}
                min={0}
                clampBehavior="none"
                onChange={(val) => applySimpleMacroChange(item, 'calories', val, false)}
              />
              <NumberInput
                size="xs"
                label="חלבון"
                placeholder="0"
                value={itemDraft?.protein !== undefined ? itemDraft.protein : item.macros.protein}
                min={0}
                decimalScale={1}
                clampBehavior="none"
                onChange={(val) => applySimpleMacroChange(item, 'protein', val, false)}
              />
              <NumberInput
                size="xs"
                label="פחמימה"
                placeholder="0"
                value={itemDraft?.carbs !== undefined ? itemDraft.carbs : item.macros.carbs}
                min={0}
                decimalScale={1}
                clampBehavior="none"
                onChange={(val) => applySimpleMacroChange(item, 'carbs', val, false)}
              />
              <NumberInput
                size="xs"
                label="שומן"
                placeholder="0"
                value={itemDraft?.fat !== undefined ? itemDraft.fat : item.macros.fat}
                min={0}
                decimalScale={1}
                clampBehavior="none"
                onChange={(val) => applySimpleMacroChange(item, 'fat', val, false)}
              />
            </div>
            <button
              type="button"
              aria-label={`הסר ${item.name}`}
              onClick={() => onRemoveItem(item.id)}
              style={{
                alignSelf: 'flex-start',
                minHeight: 36,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                background: 'transparent',
                border: 0,
                padding: 0,
                color: 'var(--danger-text)',
                fontFamily: 'inherit',
                fontSize: 13.5,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <Trash2 size={14} />
              הסר מרכיב
            </button>
          </div>
        )}
      </Collapse>
      <WhatsAppContextMenu
        opened={Boolean(contextTarget)}
        anchor={contextTarget?.anchor}
        onClose={() => setContextTarget(null)}
        previewTitle={contextTarget?.target.name}
        previewBadge={
          contextTarget?.parent ? contextTarget.parent.name : undefined
        }
        previewSubtitle={
          contextTarget
            ? `${Math.round(contextTarget.target.grams)}g · ${Math.round(
                contextTarget.target.macros.calories
              )} קק״ל · ח׳ ${contextTarget.target.macros.protein}g`
            : undefined
        }
        items={contextMenuItems}
      />
    </div>
  );
}

function CustomDishScaleInput({
  onApply,
}: {
  onApply: (factor: number) => void;
}) {
  const [draft, setDraft] = useState('');
  const normalized = draft.trim().replace(',', '.');
  const parsed = normalized ? Number(normalized) : NaN;
  const isValid =
    Number.isFinite(parsed) &&
    parsed >= 0.05 &&
    parsed <= 20 &&
    Math.abs(parsed - 1) > 1e-6;

  const commit = () => {
    if (!isValid) return;
    onApply(Math.round(parsed * 1000) / 1000);
    setDraft('');
  };

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
      }}
    >
      <input
        type="text"
        dir="ltr"
        inputMode="decimal"
        value={draft}
        aria-label="מקדם הכפלה מותאם אישית"
        placeholder="×0.7"
        onChange={(e) => {
          const val = e.target.value.replace(/[^0-9.,]/g, '');
          setDraft(val);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          }
        }}
        className="num-mono ltr-num"
        style={{
          width: 58,
          height: 28,
          borderRadius: 999,
          border: '1px solid var(--line)',
          background: 'var(--surface-2)',
          color: 'var(--text)',
          fontSize: 12,
          fontWeight: 700,
          textAlign: 'center',
          padding: '0 7px',
          outline: 'none',
        }}
      />
      <button
        type="button"
        disabled={!isValid}
        onClick={commit}
        className="glass"
        style={{
          height: 28,
          padding: '0 9px',
          borderRadius: 999,
          fontSize: 11.5,
          fontWeight: 700,
          cursor: isValid ? 'pointer' : 'default',
          opacity: isValid ? 1 : 0.45,
        }}
      >
        החל
      </button>
    </span>
  );
}
