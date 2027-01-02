'use client';

import React, { useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react';
import { holdScrollForTouch, touchScrollHoldRef } from '@/lib/longPressHold';
import InlineGramsInput from './ui/InlineGramsInput';
import StepButton from './ui/StepButton';
import { Collapse, NumberInput, TextInput } from '@mantine/core';
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CopyPlus,
  ClipboardPaste,
  CornerUpLeft,
  Layers,
  MessageSquare,
  Minus,
  MoreVertical,
  Plus,
  RefreshCw,
  Scissors,
  Trash2,
  Wand2,
  Info,
  LogOut,
  Ungroup,
} from 'lucide-react';
import { ItemTimePill } from './ui/ItemTimePill';
import { LoggedFoodItem, MealChatQuotedTarget } from '@/types/nutrition';
import {
  clampGrams,
  hasCompositeComponents,
  isPotPlate,
  recalculateParentDish,
  isAiInvolvedItem,
  applyManualMacroEdit,
  scaleCompositeDishByFactor,
  scaleLoggedItemToGrams,
  scaleSimpleFoodItemGrams,
  stripNestedComponents,
} from '@/lib/compositeDishes';
import { buildQuotedTargetFromItem } from '@/lib/mealChat';
import { parseOptionalDecimal } from '@/lib/numericInput';
import {
  aiValuesLabel,
  hasCatalogToggle,
  hasInedibleToggle,
  hasPrepAlternative,
  hasVariantAlternative,
  inedibleLabel,
  shortOtherLabel,
  swapCatalogValues,
  swapPrepState,
  swapVariant,
  toggleInedible,
} from '@/lib/prepState';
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
  /** "בטל קבוצה" (dish menu): the dish becomes its components in place (not offered for a home-pot plate). */
  onUngroupDish?: (dishId: string) => void;
  /** "הוצא מהמנה": one component becomes a separate item of the meal. */
  onExtractComponent?: (dishId: string, componentId: string) => void;
  canSyncBackPreset?: boolean;
  onSyncBackPreset?: (dish: LoggedFoodItem) => void;
  itemDraft?: ItemFieldDraft;
  onDraftChange?: (id: string, draft: ItemFieldDraft | null) => void;
  highlightedItemId?: string | null;
  onQuoteToChat?: (target: MealChatQuotedTarget) => void;
  onRequestEditWithAi?: (targetId: string) => void;
  onSaveAsSavedMeal?: (targetId: string) => void;
  /** Copy / cut / duplicate exactly this item or ingredient, whatever else is selected. */
  /** The item's menu was opened (the drawer then loads what a copy needs). */
  onItemMenuOpen?: () => void;
  onClipboardAction?: (action: 'copy' | 'cut' | 'duplicate', targetId: string) => void;
  /** Paste the clipboard into this dish. */
  onPasteIntoDish?: (dishId: string) => void;
  /** The clipboard holds something that this dish can take. */
  canPasteIntoDish?: boolean;
  /** Items and ingredients cut from this meal and still waiting to be pasted: shown dimmed. */
  cutIds?: Set<string>;
  /** Present when the meal has an AI explanation: an (i) next to "הערכת AI" opens it for this item. */
  onShowAiExplanation?: (itemName: string, item?: LoggedFoodItem) => void;
  /**
   * Whether this item / component has an AI explanation. Items without the "הערכת AI" badge (reported in text,
   * composite dishes) then get a standalone (i) next to their name.
   */
  hasAiExplanation?: (item: LoggedFoodItem) => boolean;
}

/**
 * (i) inside the "הערכת AI" badge. The badge sits inside the row's expand button, so this is a span with
 * button semantics that stops the click from also expanding / collapsing the row, stacked above the button's
 * enlarged tap layer.
 */
function AiExplanationInfo({
  name,
  item,
  onShow,
  standalone = false,
}: {
  name: string;
  item?: LoggedFoodItem;
  onShow: (name: string, item?: LoggedFoodItem) => void;
  standalone?: boolean;
}) {
  const open = (e: React.SyntheticEvent) => {
    e.stopPropagation();
    e.preventDefault();
    onShow(name, item);
  };
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={`הסבר ה-AI על ${name}`}
      data-no-swipe="true"
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') open(e);
      }}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        marginInlineStart: 4,
        verticalAlign: 'middle',
        lineHeight: 0,
        cursor: 'pointer',
        position: 'relative',
        // Without a badge around it: the neutral text colour, like the other row details.
        ...(standalone ? { color: 'var(--text-2)' } : {}),
        // Above the row button's enlarged tap layer (.hit-44-auto::after), which is painted over its children.
        zIndex: 1,
      }}
    >
      {/* A drawn icon: a text "i" sits on the font's baseline and never centres in the circle. */}
      <Info size={14} strokeWidth={2.4} aria-hidden />
      {/* Larger hit area than the 14px circle. */}
      <span aria-hidden style={{ position: 'absolute', inset: -12 }} />
    </span>
  );
}

/**
 * "הערכת AI" badge. When a generic catalog row differs from the AI values, the badge is a toggle:
 * "הערכת AI ⇄" (AI values, the default) <-> "AI ומאגר ⇄" (the catalog row's). Same span-with-button-semantics
 * trick as the (i): the badge sits inside the row's expand button.
 */
function AiValuesBadge({
  item,
  small = false,
  onChange,
}: {
  item: LoggedFoodItem;
  small?: boolean;
  onChange: (next: LoggedFoodItem) => void;
}) {
  const toggle = hasCatalogToggle(item);
  const label = aiValuesLabel(item);
  const style: React.CSSProperties = {
    verticalAlign: 'middle',
    marginInlineStart: small ? 0 : 6,
    whiteSpace: 'nowrap',
    fontSize: small ? 10.5 : 11,
    fontWeight: 700,
    padding: '1px 6px',
    borderRadius: 999,
    background: item.catalogRef?.applied ? 'rgba(59, 130, 246, 0.14)' : 'rgba(245, 158, 11, 0.14)',
    color: item.catalogRef?.applied ? 'var(--info-text, #2563eb)' : 'var(--warn-text)',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    position: 'relative',
    zIndex: 1,
  };
  if (!toggle) return <span style={style}>{label}</span>;
  const swap = (e: React.SyntheticEvent) => {
    e.stopPropagation();
    e.preventDefault();
    onChange(swapCatalogValues(item));
  };
  return (
    <span
      role="button"
      tabIndex={0}
      data-no-swipe="true"
      aria-label={
        item.catalogRef!.applied
          ? `${item.name}: מוצגים ערכי המאגר (${item.catalogRef!.name}). החלף להערכת AI`
          : `${item.name}: מוצגת הערכת AI. החלף לערכי המאגר (${item.catalogRef!.name})`
      }
      onClick={swap}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') swap(e);
      }}
      style={{ ...style, cursor: 'pointer' }}
    >
      {label}
      <span aria-hidden style={{ opacity: 0.7 }}>⇄</span>
      {/* Larger hit area than the small badge. */}
      <span aria-hidden style={{ position: 'absolute', inset: '-10px -4px' }} />
    </span>
  );
}

/**
 * One-tap variants the AI could not settle: serving state (מבושל <-> יבש), when the user gave the grams whether
 * that weight included bones/peel/pit (עם עצמות <-> בלי), and the composition (עם עור <-> בלי, מסוננת <-> בשמן). Each pill shows the current value strong and
 * the other one faint, so two of them still fit one short row.
 */
function VariantPill({ current, other, ariaLabel, onTap }: { current: string; other: string; ariaLabel: string; onTap: () => void }) {
  return (
    <button
      type="button"
      data-no-swipe="true"
      aria-label={ariaLabel}
      onClick={(e) => {
        e.stopPropagation();
        onTap();
      }}
      className="glass"
      style={{
        height: 24,
        padding: '0 8px',
        borderRadius: 999,
        fontSize: 11.5,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }}
    >
      {/* No icon: the ⇄ already says "tap to swap", and two pills must fit one row next to the stepper. */}
      <span style={{ fontWeight: 800, color: 'var(--accent)' }}>{current}</span>
      <span aria-hidden style={{ color: 'var(--text-3)', fontWeight: 600 }}>⇄ {other}</span>
    </button>
  );
}

function ItemVariantToggles({ item, onChange }: { item: LoggedFoodItem; onChange: (next: LoggedFoodItem) => void }) {
  const prep = hasPrepAlternative(item);
  const inedible = hasInedibleToggle(item);
  const variant = hasVariantAlternative(item);
  if (!prep && !inedible && !variant) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {prep && (
        <VariantPill
          current={item.prepState!}
          other={item.prepAlternative!.stateLabel}
          ariaLabel={`החלף מצב ${item.name} מ${item.prepState} ל${item.prepAlternative!.stateLabel}`}
          onTap={() => onChange(swapPrepState(item))}
        />
      )}
      {inedible && (
        <VariantPill
          current={inedibleLabel(item.inedible!)}
          other={item.inedible!.included ? 'בלי' : 'עם'}
          ariaLabel={`${item.name}: המשקל ${inedibleLabel(item.inedible!)}, החלף ל${inedibleLabel(item.inedible!, !item.inedible!.included)}`}
          onTap={() => onChange(toggleInedible(item))}
        />
      )}
      {variant && (
        <VariantPill
          current={item.variantAlternative!.currentLabel}
          other={shortOtherLabel(item.variantAlternative!.currentLabel, item.variantAlternative!.otherLabel)}
          ariaLabel={`${item.name}: ${item.variantAlternative!.currentLabel}, החלף ל${item.variantAlternative!.otherLabel}`}
          onTap={() => onChange(swapVariant(item))}
        />
      )}
    </div>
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
  onUngroupDish,
  onExtractComponent,
  canSyncBackPreset,
  onSyncBackPreset,
  itemDraft,
  onDraftChange,
  highlightedItemId,
  onQuoteToChat,
  onRequestEditWithAi,
  onSaveAsSavedMeal,
  onItemMenuOpen,
  onClipboardAction,
  onPasteIntoDish,
  canPasteIntoDish = false,
  cutIds,
  onShowAiExplanation,
  hasAiExplanation,
}: CompositeDishRowProps) {
  const hideMenuDots = useIsNativeOrHomeScreenApp();
  const isComposite = hasCompositeComponents(item);
  // a home-pot plate: cooked plate grams over raw-pot proportions, so it is never split (compositeDishes.isPotPlate)
  const canSplit = isComposite && !isPotPlate(item);
  const [compEditingId, setCompEditingId] = useState<string | null>(null);
  const [compDrafts, setCompDrafts] = useState<Record<string, ItemFieldDraft>>({});
  const [swipeOffsets, setSwipeOffsets] = useState<Record<string, number>>({});
  const [contextTarget, setContextTarget] = useState<{
    target: LoggedFoodItem;
    parent?: LoggedFoodItem;
    anchor?: WhatsAppContextMenuAnchor;
  } | null>(null);
  useEffect(() => {
    if (contextTarget) onItemMenuOpen?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextTarget]);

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
    ref: touchScrollHoldRef,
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
            holdScrollForTouch();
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
      holdScrollForTouch();
      setContextTarget({ target, parent, anchor: { x: e.clientX, y: e.clientY } });
    },
  });

  const contextMenuItems = useMemo<WhatsAppContextMenuItem[]>(() => {
    if (!contextTarget) return [];
    const { target, parent } = contextTarget;
    const out: WhatsAppContextMenuItem[] = [];
    if (onClipboardAction) {
      out.push(
        { id: 'copy', label: 'העתק', icon: <Copy size={18} />, inRow: true, onSelect: () => onClipboardAction('copy', target.id) },
        { id: 'cut', label: 'גזור', icon: <Scissors size={18} />, inRow: true, onSelect: () => onClipboardAction('cut', target.id) },
        { id: 'duplicate', label: 'שכפל', icon: <CopyPlus size={18} />, inRow: true, onSelect: () => onClipboardAction('duplicate', target.id) }
      );
    }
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
    if (!parent && isComposite && onPasteIntoDish) {
      out.push({
        id: 'paste',
        label: 'הדבק בתוך המנה',
        icon: <ClipboardPaste size={16} />,
        disabled: !canPasteIntoDish,
        onSelect: () => onPasteIntoDish(target.id),
      });
    }
    if (parent && onExtractComponent && parent.components!.length > 1) {
      out.push({
        id: 'extract',
        label: 'הוצא מהמנה',
        icon: <LogOut size={16} />,
        onSelect: () => onExtractComponent(parent.id, target.id),
      });
    }
    if (!parent && canSplit && onUngroupDish) {
      out.push({
        id: 'ungroup-dish',
        label: 'בטל קבוצה',
        icon: <Ungroup size={16} />,
        onSelect: () => onUngroupDish(target.id),
      });
    }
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
    canPasteIntoDish,
    canSplit,
    contextTarget,
    onClipboardAction,
    onExtractComponent,
    onPasteIntoDish,
    isComposite,
    item,
    onQuoteToChat,
    onRemoveItem,
    onRequestEditWithAi,
    onSaveAsSavedMeal,
    onUngroupDish,
    onUpdateItem,
  ]);

  // Finer steps for small amounts (a flat 10 g is +50% on a 20 g item); exact values are typed in the grams field.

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
      // Changing grams rescales the macros, so macro drafts typed earlier are stale: drop them
      // (otherwise the field keeps showing the old number and the meal save would apply it).
      [comp.id]: { grams: val },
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

  /** "הערכת AI" = the AI was involved in this entry (dish or single item), not where the grams came from. */
  const showAiBadge = isAiInvolvedItem(item);

  const applyTopItemScale = (factor: number) => {
    onDraftChange?.(item.id, null);
    onUpdateItem(scaleCompositeDishByFactor(item, factor));
  };

  // +/- steppers: exactly 1 g per tap; holding repeats/accelerates (see StepButton). Refs keep the
  // running total correct between React renders while a hold is repeating.
  const stepAcc = useRef<{ id: string; from: number; to: number } | null>(null);
  const stepTop = (delta: number) => {
    const acc = stepAcc.current;
    const base = acc && acc.id === item.id && acc.from === item.grams ? acc.to : item.grams;
    const next = clampGrams(Math.round((base + delta) * 10) / 10, base);
    if (next === base) return;
    stepAcc.current = { id: item.id, from: item.grams, to: next };
    onDraftChange?.(item.id, null);
    onUpdateItem(scaleLoggedItemToGrams(item, next));
  };
  const stepComp = (comp: LoggedFoodItem, delta: number) => {
    const acc = stepAcc.current;
    const base = acc && acc.id === comp.id && acc.from === comp.grams ? acc.to : comp.grams;
    const next = clampGrams(Math.round((base + delta) * 10) / 10, base);
    if (next === base) return;
    stepAcc.current = { id: comp.id, from: comp.grams, to: next };
    const scaled = scaleSimpleFoodItemGrams({ ...comp, inputConfidence: 'reported' }, next);
    onUpdateItem(
      recalculateParentDish({
        ...item,
        components: item.components!.map((c) => (c.id === comp.id ? stripNestedComponents(scaled) : c)),
      })
    );
  };
  const stepBtnStyle = (w: number, h: number): React.CSSProperties => ({
    width: w,
    height: h,
    borderRadius: 999,
    border: 0,
    background: 'transparent',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
  });

  const renderScaleControls = (label: string, extraRight?: React.ReactNode) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    {/* Always a single line: nothing here may wrap (the optional extra action sits on its own line below). */}
    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'nowrap', whiteSpace: 'nowrap' }}>
      <span style={{ fontSize: 12, color: 'var(--text-2)', fontWeight: 600, flexShrink: 0 }}>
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
            flexShrink: 0,
          }}
        >
          {sc.label}
        </button>
      ))}
      <CustomDishScaleInput onApply={applyTopItemScale} />
    </div>
    {extraRight}
    </div>
  );

  const showMenuDots = !hideMenuDots && Boolean(onQuoteToChat || onRequestEditWithAi) && !selectionMode;
  const infoCol = selectionMode ? 2 : 1;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const mainRowRef = useCallback((el: HTMLDivElement | null) => {
    rowRef.current = el;
    const removeHold = touchScrollHoldRef(el);
    return () => {
      rowRef.current = null;
      removeHold?.();
    };
  }, []);
  const titleRef = useRef<HTMLButtonElement | null>(null);
  const detailsRef = useRef<HTMLDivElement | null>(null);
  const stepperRef = useRef<HTMLSpanElement | null>(null);
  const [rowWidth, setRowWidth] = useState(0);
  const [stackedTitle, setStackedTitle] = useState(false);
  /** Everything that changes how many lines the row takes; a change means measure again in the normal layout. */
  const layoutSignature = [
    rowWidth, item.name, showAiBadge, item.catalogRef?.applied, item.macros.calories, item.macros.protein, item.macros.carbs, item.macros.fat,
    item.itemTime, item.coachBadge, item.coachPrevSummary, item.recipeYieldGrams, isComposite, selectionMode, item.isAiFallback,
  ].join('|');
  const measuredSignatureRef = useRef('');
  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setRowWidth(Math.round(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    // Measured only in the normal layout (stacked gives the title more room, which would undo the decision).
    // Runs before paint, so switching never flashes.
    if (measuredSignatureRef.current === layoutSignature) return;
    if (stackedTitle) {
      setStackedTitle(false);
      return;
    }
    measuredSignatureRef.current = layoutSignature;
    const title = titleRef.current;
    const details = detailsRef.current;
    if (!title || !details || rowWidth === 0) return;
    const lineH = parseFloat(getComputedStyle(title).lineHeight) || 23;
    const titleLines = Math.max(1, Math.round(title.getBoundingClientRect().height / lineH));
    // Rows of the details line: element tops more than 8px apart (a chip sits a pixel or two off the text).
    const tops = Array.from(details.children)
      .map((c) => (c as HTMLElement).getBoundingClientRect().top)
      .sort((a, b) => a - b);
    let detailRows = 1;
    for (let i = 1; i < tops.length; i++) if (tops[i] - tops[i - 1] > 8) detailRows++;
    if (titleLines + detailRows >= 4) setStackedTitle(true);
  }, [layoutSignature, stackedTitle, rowWidth]);
  const topSwipeOffset = swipeOffsets[item.id] || 0;
  const isTopHighlighted = highlightedItemId === item.id;

  return (
    <div
      id={`spot-meal-item-${item.id}`}
      style={{
        opacity: cutIds?.has(item.id) ? 0.5 : 1,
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
        ref={mainRowRef}
        style={{
          // Grid, so the title can either sit next to the stepper (normal) or span the whole row above it
          // (stackedTitle: when the row would take 4+ lines, the stepper is centred on the two lines below).
          display: 'grid',
          gridTemplateColumns: `${selectionMode ? 'auto ' : ''}minmax(0, 1fr) auto${showMenuDots ? ' auto' : ''}`,
          columnGap: 8,
          rowGap: 4,
          alignItems: 'center',
          transform: topSwipeOffset !== 0 ? `translateX(${topSwipeOffset}px)` : undefined,
          transition: topSwipeOffset !== 0 ? 'none' : 'transform 160ms ease',
          touchAction: 'pan-y',
          WebkitTouchCallout: 'none',
          userSelect: 'none',
        }}
      >
        {selectionMode && (
          <span style={{ gridColumn: 1, gridRow: '1 / span 2', display: 'flex', alignItems: 'center' }}>
            <CheckboxPill
              checked={isParentFullySelected}
              indeterminate={isParentIndeterminate}
              ariaLabel={`בחר ${item.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSelectTop(item);
              }}
            />
          </span>
        )}

          <button
            ref={titleRef}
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
              // Inline flow, not flex: a badge follows the LAST word of a long name (wrapping with it) instead of
              // dropping to a line of its own under the whole name.
              display: 'block',
              lineHeight: 1.45,
              gridColumn: stackedTitle ? `${infoCol} / -1` : infoCol,
              gridRow: 1,
              alignSelf: 'end',
            }}
          >
            {(() => {
              // The AI mark sticks to the LAST word of the name: a long name wraps as "פסטה ברוטב" /
              // "עגבניות [הערכת AI]" instead of leaving the badge alone on a line of its own.
              const words = item.name.trim().split(/\s+/);
              const last = words.pop() || '';
              const head = words.join(' ');
              const info =
                onShowAiExplanation && hasAiExplanation?.(item) ? (
                  <AiExplanationInfo name={item.name} item={item} onShow={onShowAiExplanation} standalone />
                ) : null;
              const aiMark = showAiBadge ? (
                <>
                  <AiValuesBadge
                    item={item}
                    onChange={(next) => {
                      onDraftChange?.(item.id, null);
                      onUpdateItem(next);
                    }}
                  />
                  {info}
                </>
              ) : (
                info
              );
              return (
                <span style={{ fontSize: 16, fontWeight: 700 }}>
                  {head ? `${head} ` : ''}
                  <span style={{ whiteSpace: 'nowrap' }}>
                    {last}
                    {aiMark}
                  </span>
                </span>
              );
            })()}
            {item.recipeYieldGrams && item.recipeYieldGrams > 0 && (
              <span
                className="num-mono"
                style={{
                  verticalAlign: 'middle',
                  marginInlineStart: 6,
                  whiteSpace: 'nowrap',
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
                  verticalAlign: 'middle',
                  marginInlineStart: 6,
                  whiteSpace: 'nowrap',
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
          </button>

          <div style={{ gridColumn: infoCol, gridRow: 2, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4, alignSelf: 'start' }}>
          <div
            ref={detailsRef}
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
            {isComposite && (
              <span
                style={{
                  // Same size as the "הערכת AI" badge, so the dish row keeps the rhythm of the other rows.
                  fontSize: 11,
                  fontWeight: 700,
                  padding: '1px 6px',
                  borderRadius: 999,
                  background: 'var(--surface-2)',
                  color: 'var(--text-2)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                }}
              >
                <Layers size={11} />
                <span>{item.components!.length} מרכיבים</span>
                {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </span>
            )}
            <span>· ח׳ {item.macros.protein}g · פ׳ {item.macros.carbs}g · ש׳ {item.macros.fat}g</span>
            {item.isAiFallback ? ' · לא AI' : ''}
            {item.itemTime ? ` · ${item.itemTime}` : ''}
            {item.coachBadge === 'edited' && item.coachPrevSummary
              ? ` · קודם: ${item.coachPrevSummary}`
              : ''}
          </div>
          </div>

        {/* Variant toggles get their own full-width row: next to the stepper two pills would wrap into two lines. */}
        {!isComposite && (hasPrepAlternative(item) || hasInedibleToggle(item) || hasVariantAlternative(item)) && (
          <div style={{ gridColumn: `${infoCol} / -1`, gridRow: 3, minWidth: 0 }}>
            <ItemVariantToggles
              item={item}
              onChange={(next) => {
                onDraftChange?.(item.id, null);
                onUpdateItem(next);
              }}
            />
          </div>
        )}

        {/* סטפר מהיר (- / +) שעובד גם על מנה שלמה בפרופורציה! */}
        <span
          ref={stepperRef}
          style={{
            gridColumn: infoCol + 1,
            gridRow: stackedTitle ? 2 : '1 / span 2',
            alignSelf: 'center',
            justifySelf: 'end',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 2,
            padding: 3,
            borderRadius: 999,
            background: 'var(--surface-2)',
            flex: 'none',
          }}
        >
          <StepButton
            dir={-1}
            ariaLabel={`הפחת כמות ${item.name}`}
            onStep={stepTop}
            style={{ ...stepBtnStyle(38, 36), color: 'var(--text-2)' }}
          >
            <Minus size={15} strokeWidth={2.2} />
          </StepButton>
          <InlineGramsInput
            value={item.grams}
            ariaLabel={`גרמים ${item.name}`}
            onFocus={() => {
              dishGramsBaseline.current = item;
            }}
            onBlur={() => {
              dishGramsBaseline.current = null;
            }}
            onCommit={(parsed) => {
              onDraftChange?.(item.id, null);
              const base = dishGramsBaseline.current ?? item;
              const target = clampGrams(parsed, base.grams);
              if (Math.round(target * 10) === Math.round(item.grams * 10)) return;
              onUpdateItem(scaleLoggedItemToGrams(base, target));
            }}
          />
          <StepButton
            dir={1}
            ariaLabel={`הוסף כמות ${item.name}`}
            onStep={stepTop}
            style={{ ...stepBtnStyle(38, 36), color: 'var(--text)' }}
          >
            <Plus size={15} strokeWidth={2.2} />
          </StepButton>
        </span>
        {showMenuDots && (
          <button
            type="button"
            data-no-swipe="true"
            aria-label={`אפשרויות עבור ${item.name}`}
            onClick={(e) => {
              e.stopPropagation();
              setContextTarget({ target: item, anchor: anchorFromPointerEvent(e) });
            }}
            style={{
              gridColumn: infoCol + 2,
              gridRow: stackedTitle ? 2 : '1 / span 2',
              alignSelf: 'center',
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


            {/* סקיילינג לכל המנה בלחיצה + עדכון Preset אם שונתה */}
            {renderScaleControls(
              'הכפלה:',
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
                // Inside an AI dish every component is AI: the dish's badge says it once. A component gets its own
                // badge only in a dish the AI did not make (e.g. an AI item added to a hand-built dish).
                // ...or when it is a toggle point: its catalog values can be switched on.
                const compAiBadge = (!showAiBadge && isAiInvolvedItem(comp)) || Boolean(comp.catalogRef);
                const updateComp = (next: LoggedFoodItem) => {
                  setCompDrafts((prev) => {
                    const rest = { ...prev };
                    delete rest[comp.id];
                    return rest;
                  });
                  onUpdateItem(
                    recalculateParentDish({
                      ...item,
                      components: item.components!.map((c) => (c.id === comp.id ? stripNestedComponents(next) : c)),
                    })
                  );
                };
                const compSwipeOffset = swipeOffsets[comp.id] || 0;
                const isCompHighlighted = highlightedItemId === comp.id;

                return (
                  <div
                    key={comp.id}
                    id={`spot-meal-item-${comp.id}`}
                    style={{
                      opacity: cutIds?.has(comp.id) ? 0.5 : 1,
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
                          {onShowAiExplanation &&
                            !compAiBadge &&
                            hasAiExplanation?.(comp) && (
                              <AiExplanationInfo name={comp.name} item={comp} onShow={onShowAiExplanation} standalone />
                            )}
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
                          {compAiBadge && (
                            <>
                              <AiValuesBadge item={comp} small onChange={updateComp} />
                              {onShowAiExplanation && hasAiExplanation?.(comp) && (
                                <AiExplanationInfo name={comp.name} item={comp} onShow={onShowAiExplanation} standalone />
                              )}
                            </>
                          )}
                          <ItemVariantToggles item={comp} onChange={updateComp} />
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
                        <StepButton
                          dir={-1}
                          ariaLabel={`הפחת ${comp.name}`}
                          onStep={(d) => stepComp(comp, d)}
                          style={{ ...stepBtnStyle(30, 28), color: 'var(--text-2)' }}
                        >
                          <Minus size={13} />
                        </StepButton>
                        <InlineGramsInput
                          value={comp.grams}
                          ariaLabel={`גרמים ${comp.name}`}
                          onCommit={(parsed) => applyComponentGramsChange(comp, parsed)}
                        />
                        <StepButton
                          dir={1}
                          ariaLabel={`הוסף ${comp.name}`}
                          onStep={(d) => stepComp(comp, d)}
                          style={{ ...stepBtnStyle(30, 28), color: 'var(--text)' }}
                        >
                          <Plus size={13} />
                        </StepButton>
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
                        {onExtractComponent && item.components!.length > 1 && (
                          <button
                            type="button"
                            onClick={() => onExtractComponent(item.id, comp.id)}
                            style={{
                              alignSelf: 'flex-start',
                              background: 'transparent',
                              border: 0,
                              padding: '4px 0',
                              color: 'var(--info-text)',
                              fontSize: 12.5,
                              fontWeight: 700,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              cursor: 'pointer',
                            }}
                          >
                            <LogOut size={13} />
                            <span>הוצא מהמנה</span>
                          </button>
                        )}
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
            {renderScaleControls('הכפלה:')}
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
                  onDraftChange?.(item.id, { grams: val });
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
        flexShrink: 0,
        whiteSpace: 'nowrap',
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
          width: 54,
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
