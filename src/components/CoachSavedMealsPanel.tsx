'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Select, Textarea } from '@mantine/core';
import {
  Bookmark,
  ChevronDown,
  ChevronUp,
  Loader2,
  MessageSquare,
  Reply,
  Ruler,
  Send,
  Utensils,
  ClipboardPaste,
  Copy,
} from 'lucide-react';
import {
  MealChatMessage,
  MealChatQuotedTarget,
  MealChatTargetKind,
  SavedMealPreset,
  TraineeCustomUnit,
  TraineeProfile,
  TraineeServingTool,
  UserRole,
} from '@/types/nutrition';
import {
  countUnreadChatMessages,
  getEffectivePresetChat,
  getEffectivePresetChatReadState,
  getPresetChatSummary,
} from '@/lib/mealChat';
import { MealChatSection } from './chat/MealChatSection';
import { MealChatComposer } from './chat/MealChatComposer';
import { ImageLightbox } from './ui/ImageLightbox';
import { ServingToolsManagerModal } from './ServingToolsManagerModal';
import { CustomFoodsLibraryPanel } from './CustomFoodsLibraryPanel';
import { PASTE_ERROR_HE, clipboardFromPreset, clipboardText, presetFromClipboard } from '@/lib/mealClipboard';
import { setFoodClipboard, useFoodClipboard, writeSystemClipboard } from '@/lib/foodClipboard';
import type { CustomFoodsMutationResult } from './CustomFoodModal';
import { getCombinedTraineeMealSlots } from '@/lib/mealSlots';

export type SavedMealActionFn = (
  traineeId: string,
  payload: { op: 'upsert' | 'delete'; preset?: Partial<SavedMealPreset>; presetId?: string }
) => Promise<{ error?: string }>;

interface CoachSavedMealsPanelProps {
  onSavedMealAction?: SavedMealActionFn;
  trainee: TraineeProfile;
  currentUserId: string;
  actorRole?: UserRole;
  initialExpandedPresetId?: string | null;
  focusChatNonce?: number;
  onReplySavedMeal?: (
    traineeId: string,
    payload: { presetId: string; reply: string; promoteToSlotId?: string }
  ) => Promise<{ error?: string }>;
  onSendChatMessage?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
    text: string;
    photoUrls: string[];
    quotedTargets?: MealChatQuotedTarget[];
    replyToMessageId?: string;
    clientMessageId: string;
    promoteToSlotId?: string;
  }) => Promise<{ ok: boolean; error?: string; promotedOptionText?: string }>;
  onEditChatMessage?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
    messageId: string;
    text: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onDeleteChatMessage?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
    messageId: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onMarkChatRead?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
  }) => Promise<void> | void;
  onSyncActiveChatThread?: (payload: {
    traineeId: string;
    targetKind: MealChatTargetKind;
    date?: string;
    mealSlotId?: string;
    presetId?: string;
    since?: string;
  }) => Promise<{ chatSyncStamp?: string }>;
  onManageToolsAndUnits?: (
    traineeId: string,
    payload: {
      customServingTools?: TraineeServingTool[];
      customFoodUnits?: TraineeCustomUnit[];
    }
  ) => Promise<{ error?: string }>;
  onCustomFoodsUpdated?: (res: CustomFoodsMutationResult) => void;
}

export function CoachSavedMealsPanel({
  trainee,
  currentUserId,
  actorRole = 'coach',
  initialExpandedPresetId = null,
  focusChatNonce = 0,
  onReplySavedMeal,
  onSavedMealAction,
  onSendChatMessage,
  onEditChatMessage,
  onDeleteChatMessage,
  onMarkChatRead,
  onSyncActiveChatThread,
  onManageToolsAndUnits,
  onCustomFoodsUpdated,
}: CoachSavedMealsPanelProps) {
  const [expandedPresetId, setExpandedPresetId] = useState<string | null>(
    initialExpandedPresetId
  );
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [promoteSlots, setPromoteSlots] = useState<Record<string, string>>({});
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [toolsModalOpen, setToolsModalOpen] = useState(false);
  const [customFoodsOpen, setCustomFoodsOpen] = useState(false);
  const [banner, setBanner] = useState<{ msg: string; isError?: boolean } | null>(null);

  // Unified chat interaction state for the expanded preset
  const [chatQuotedTargets, setChatQuotedTargets] = useState<MealChatQuotedTarget[]>([]);
  const [chatReplyToMsg, setChatReplyToMsg] = useState<MealChatMessage | null>(null);
  const [chatEditingMsg, setChatEditingMsg] = useState<MealChatMessage | null>(null);
  const [composerFocusNonce, setComposerFocusNonce] = useState(0);
  const [highlightedItemId, setHighlightedItemId] = useState<string | null>(null);
  const [lightboxImages, setLightboxImages] = useState<string[]>([]);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);

  const syncStampRef = useRef<string | undefined>(undefined);
  const lastActivityRef = useRef<number>(Date.now());
  const lastMarkedSigRef = useRef<string>('');

  useEffect(() => {
    if (initialExpandedPresetId && focusChatNonce > 0) {
      setExpandedPresetId(initialExpandedPresetId);
      setComposerFocusNonce((n) => n + 1);
      const timer = setTimeout(() => {
        const el = document.getElementById(`spot-coach-preset-${initialExpandedPresetId}`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [initialExpandedPresetId, focusChatNonce]);

  useEffect(() => {
    setChatQuotedTargets([]);
    setChatReplyToMsg(null);
    setChatEditingMsg(null);
    syncStampRef.current = undefined;
  }, [expandedPresetId, trainee.id]);

  const sortedMeals = useMemo(() => {
    return [...(trainee.savedMeals || [])].sort((a, b) => {
      const aUnread = getPresetChatSummary(a)?.unreadForCoach ?? 0;
      const bUnread = getPresetChatSummary(b)?.unreadForCoach ?? 0;
      if ((bUnread > 0 ? 1 : 0) !== (aUnread > 0 ? 1 : 0)) {
        return bUnread > 0 ? 1 : -1;
      }
      if (bUnread !== aUnread) return bUnread - aUnread;
      const aAt = getPresetChatSummary(a)?.lastAt || a.updatedAt || '';
      const bAt = getPresetChatSummary(b)?.lastAt || b.updatedAt || '';
      return bAt.localeCompare(aAt);
    });
  }, [trainee.savedMeals]);

  const activeExpandedPreset: SavedMealPreset | null = useMemo(
    () =>
      expandedPresetId
        ? sortedMeals.find((m) => m.id === expandedPresetId) || null
        : null,
    [expandedPresetId, sortedMeals]
  );

  const activeChatMsgs = useMemo(
    () => (activeExpandedPreset ? getEffectivePresetChat(activeExpandedPreset) : []),
    [activeExpandedPreset]
  );
  const activeChatReadState = useMemo(
    () =>
      activeExpandedPreset
        ? getEffectivePresetChatReadState(activeExpandedPreset)
        : undefined,
    [activeExpandedPreset]
  );
  const activeUnreadForCoach = useMemo(
    () =>
      countUnreadChatMessages(
        activeChatMsgs,
        activeChatReadState,
        actorRole === 'admin' ? 'admin' : 'coach'
      ),
    [activeChatMsgs, activeChatReadState, actorRole]
  );

  useEffect(() => {
    if (!activeExpandedPreset || !onMarkChatRead || activeUnreadForCoach <= 0) {
      return;
    }
    const latestId = activeChatMsgs[activeChatMsgs.length - 1]?.id || 'empty';
    const sig = `${trainee.id}:preset:${activeExpandedPreset.id}:${latestId}`;
    if (lastMarkedSigRef.current === sig) return;
    lastMarkedSigRef.current = sig;
    void onMarkChatRead({
      traineeId: trainee.id,
      targetKind: 'saved_preset',
      presetId: activeExpandedPreset.id,
    });
  }, [
    activeExpandedPreset,
    activeChatMsgs,
    activeUnreadForCoach,
    trainee.id,
    onMarkChatRead,
  ]);

  // 8s ?since= Active-Chat Poll strictly when coach has an expanded saved preset chat open
  useEffect(() => {
    if (!activeExpandedPreset || !onSyncActiveChatThread) return;
    lastActivityRef.current = Date.now();
    const bump = () => {
      lastActivityRef.current = Date.now();
    };
    window.addEventListener('pointerdown', bump, { passive: true });
    window.addEventListener('keydown', bump, { passive: true });

    let cancelled = false;
    const runSync = async () => {
      if (cancelled || document.visibilityState !== 'visible' || !window.navigator.onLine) {
        return;
      }
      if (Date.now() - lastActivityRef.current > 180_000) return;
      const res = await onSyncActiveChatThread({
        traineeId: trainee.id,
        targetKind: 'saved_preset',
        presetId: activeExpandedPreset.id,
        since: syncStampRef.current,
      });
      if (!cancelled && res?.chatSyncStamp) {
        syncStampRef.current = res.chatSyncStamp;
      }
    };

    void runSync();
    const timer = setInterval(() => {
      void runSync();
    }, 8000);

    return () => {
      cancelled = true;
      window.removeEventListener('pointerdown', bump);
      window.removeEventListener('keydown', bump);
      clearInterval(timer);
    };
  }, [activeExpandedPreset, trainee.id, onSyncActiveChatThread]);

  const combinedSlots = useMemo(
    () => getCombinedTraineeMealSlots(trainee, { includeBoth: true }),
    [trainee]
  );

  const slotOptions = useMemo(() => {
    return [
      { value: '', label: 'ללא הוספה לאופציות מומלצות' },
      ...combinedSlots.map((s) => ({
        value: s.optionKey,
        label: `קדם כאופציה ב: ${s.optionLabel}`,
      })),
    ];
  }, [combinedSlots]);

  // Copy a saved meal here and paste it into another trainee's library (or diary). The food only: no photo, chat or
  // notes. The server checks that this coach may edit the trainee (trainee-manage-saved-meals).
  const clip = useFoodClipboard();
  const [pasting, setPasting] = useState(false);
  const handleCopyPreset = (m: SavedMealPreset) => {
    setFoodClipboard(clipboardFromPreset(m, trainee.id));
    writeSystemClipboard(clipboardText(m.items, m.title));
    setBanner({ msg: `"${m.title}" הועתקה. פתח מתאמן אחר ולחץ "הדבק לספרייה", או הדבק אותה ביומן.` });
  };
  const handlePasteToLibrary = async () => {
    if (!clip || !onSavedMealAction || pasting) return;
    const res = presetFromClipboard(clip, trainee.id);
    if (!res.ok) {
      setBanner({
        msg: res.error === 'FULL' ? 'גדול מדי לארוחה שמורה: עד 35 פריטים, ועד 30 מרכיבים במנה.' : PASTE_ERROR_HE[res.error],
        isError: true,
      });
      return;
    }
    setPasting(true);
    try {
      const saved = await onSavedMealAction(trainee.id, {
        op: 'upsert',
        preset: { ...res.preset, isFavorite: false, isPinned: false, useCount: 0 },
      });
      setBanner(
        saved.error
          ? { msg: saved.error, isError: true }
          : { msg: `"${res.preset.title}" נוספה לספריית הארוחות של ${trainee.name}.` }
      );
    } finally {
      setPasting(false);
    }
  };

  const handleLegacySendReply = async (presetId: string) => {
    if (!onReplySavedMeal) return;
    const reply = (replyDrafts[presetId] || '').trim();
    if (!reply) return;
    setSendingId(presetId);
    setBanner(null);
    try {
      const promoteToSlotId = promoteSlots[presetId] || undefined;
      const res = await onReplySavedMeal(trainee.id, {
        presetId,
        reply,
        promoteToSlotId,
      });
      if (res.error) {
        setBanner({ msg: res.error, isError: true });
        return;
      }
      setReplyDrafts((prev) => ({ ...prev, [presetId]: '' }));
      setBanner({ msg: 'תשובת המאמן נשמרה ונשלחה למתאמן!' });
    } finally {
      setSendingId(null);
    }
  };

  return (
    <div
      style={{
        background: 'var(--card)',
        padding: 16,
        borderRadius: 26,
        border: '1px solid var(--line)',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 17,
              fontWeight: 700,
              color: 'var(--text)',
            }}
          >
            <Bookmark size={16} />
            <span>
              ספריית ארוחות, שיחות מתאמן וכלים מוגדרים ({sortedMeals.length})
            </span>
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
            הגדר למתאמן צלחות/יחידות מידה אישיות ושוחח איתו ישירות על ארוחות שמורות.
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {clip && onSavedMealAction && (
            <button
              type="button"
              disabled={pasting}
              onClick={() => void handlePasteToLibrary()}
              className="btn-volt"
              title={`הדבק את "${clip.title}"`}
              style={{ padding: '7px 12px', fontSize: 13, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
            >
              {pasting ? <Loader2 size={13} className="spot-spinner" /> : <ClipboardPaste size={13} />}
              <span>הדבק לספרייה</span>
            </button>
          )}
          {onCustomFoodsUpdated && (
            <button
              type="button"
              onClick={() => setCustomFoodsOpen(true)}
              className="btn-surface"
              style={{
                padding: '7px 12px',
                fontSize: 13,
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                cursor: 'pointer',
                borderColor: 'var(--line-2)',
              }}
            >
              <Utensils size={13} color="currentColor" />
              <span>
                מוצרים אישיים של המתאמן ({(trainee.customFoods || []).length})
              </span>
            </button>
          )}
          {onManageToolsAndUnits && (
            <button
              type="button"
              onClick={() => setToolsModalOpen(true)}
              className="btn-surface"
              style={{
                padding: '7px 12px',
                fontSize: 13,
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                cursor: 'pointer',
                borderColor: 'var(--line-2)',
              }}
            >
              <Ruler size={13} color="currentColor" />
              <span>
                ניהול כלים ויחידות למתאמן ({(trainee.customServingTools || []).length} כלים ·{' '}
                {(trainee.customFoodUnits || []).length} יחידות)
              </span>
            </button>
          )}
        </div>
      </div>

      {banner && (
        <div
          style={{
            padding: '7px 10px',
            borderRadius: 16,
            fontSize: 13,
            fontWeight: 700,
            background: banner.isError
              ? 'rgba(239, 68, 68, 0.14)'
              : 'var(--fill-1)',
            color: banner.isError ? 'var(--danger-text)' : 'var(--text)',
          }}
        >
          {banner.msg}
        </div>
      )}

      {sortedMeals.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
          למתאמן זה עדיין אין ארוחות שמורות או שיחות פתוחות בספריית הארוחות.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {sortedMeals.slice(0, 20).map((m) => {
            const summary = getPresetChatSummary(m);
            const unreadForCoach = summary?.unreadForCoach ?? 0;
            const totalCount = summary?.count ?? 0;
            const isExpanded = expandedPresetId === m.id;
            const presetMessages = isExpanded ? activeChatMsgs : [];
            const presetReadState = isExpanded ? activeChatReadState : undefined;

            return (
              <div
                key={m.id}
                id={`spot-coach-preset-${m.id}`}
                style={{
                  background: 'var(--surface-2)',
                  border:
                    unreadForCoach > 0
                      ? '1.5px solid var(--accent-volt)'
                      : '1px solid var(--line)',
                  borderRadius: 22,
                  padding: '14px 16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    gap: 10,
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', gap: 10, alignItems: 'center', minWidth: 0, flex: '1 1 190px' }}>
                    {m.photoDataUrl && (
                      <img
                        src={m.photoDataUrl}
                        alt={m.title}
                        style={{
                          width: 44,
                          height: 44,
                          borderRadius: 16,
                          objectFit: 'cover',
                          flexShrink: 0,
                        }}
                      />
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 15, fontWeight: 700 }}>{m.title}</span>
                        {unreadForCoach > 0 ? (
                          <span
                            style={{
                              fontSize: 11.5,
                              padding: '2px 8px',
                              borderRadius: 999,
                              background: 'var(--accent-volt)',
                              color: '#050608',
                              fontWeight: 800,
                            }}
                          >
                            הודעה חדשה מהמתאמן ({unreadForCoach})
                          </span>
                        ) : totalCount > 0 ? (
                          <span
                            style={{
                              fontSize: 11.5,
                              padding: '2px 8px',
                              borderRadius: 999,
                              background: 'var(--card)',
                              border: '1px solid var(--line)',
                              color: 'var(--text-2)',
                              fontWeight: 700,
                            }}
                          >
                            שיחה ({totalCount})
                          </span>
                        ) : null}
                      </div>
                      <div className="num-mono" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                        <b>{Math.round(m.totalCalories)} קק״ל</b> · ח׳ {m.totalProtein}g · פ׳{' '}
                        {m.totalCarbs}g · ש׳ {m.totalFat}g
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    aria-label={`העתק את ${m.title}`}
                    onClick={() => handleCopyPreset(m)}
                    className="btn-surface"
                    style={{ height: 34, padding: '0 12px', borderRadius: 999, fontSize: 12.5, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}
                  >
                    <Copy size={13} />
                    <span>העתק</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedPresetId((prev) => (prev === m.id ? null : m.id))
                    }
                    className={unreadForCoach > 0 ? 'btn-volt' : 'btn-surface'}
                    style={{
                      height: 34,
                      padding: '0 12px',
                      borderRadius: 999,
                      fontSize: 12.5,
                      fontWeight: 800,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <MessageSquare size={13} />
                    <span>
                      {isExpanded
                        ? 'הסתר צ׳אט'
                        : totalCount > 0
                        ? `פתח צ׳אט (${totalCount})`
                        : 'פתח שיחה על מנה'}
                    </span>
                    {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>
                </div>

                {/* Clickable ingredient pills (when expanded, click to quote into chat) */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {m.items.map((it) => {
                    const isHil = highlightedItemId === it.id;
                    return (
                      <button
                        key={it.id}
                        type="button"
                        id={isExpanded ? `spot-coach-preset-item-${it.id}` : undefined}
                        disabled={!isExpanded || !onSendChatMessage}
                        onClick={() => {
                          if (!isExpanded) return;
                          lastActivityRef.current = Date.now();
                          setChatEditingMsg(null);
                          setChatQuotedTargets((prev) => {
                            if (prev.some((q) => q.itemId === it.id && !q.componentId)) {
                              return prev;
                            }
                            return [
                              ...prev,
                              {
                                itemId: it.id,
                                name: it.name,
                                grams: Math.round(it.grams),
                                calories: Math.round(it.macros.calories),
                              },
                            ].slice(0, 20);
                          });
                          setComposerFocusNonce((n) => n + 1);
                        }}
                        style={{
                          padding: '3px 9px',
                          borderRadius: 999,
                          fontSize: 12,
                          border: isHil
                            ? '1.5px solid var(--accent-volt)'
                            : '1px solid var(--line)',
                          background: isHil ? 'rgba(204,255,0,0.14)' : 'var(--card)',
                          color: 'var(--text-secondary)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          cursor: isExpanded && onSendChatMessage ? 'pointer' : 'default',
                          fontFamily: 'inherit',
                        }}
                      >
                        {isExpanded && onSendChatMessage && (
                          <Reply size={11} color="var(--accent)" />
                        )}
                        <span>
                          {it.itemTime ? `${it.itemTime} · ` : ''}
                          {it.name} ({it.unitLabel})
                        </span>
                      </button>
                    );
                  })}
                </div>

                {!isExpanded && summary?.lastPreview && (
                  <div
                    onClick={() => setExpandedPresetId(m.id)}
                    style={{
                      padding: '7px 10px',
                      borderRadius: 12,
                      background: 'var(--card)',
                      border: '1px solid var(--line)',
                      fontSize: 12.5,
                      color: 'var(--text-2)',
                      cursor: 'pointer',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <b style={{ color: 'var(--accent-volt)' }}>
                      {summary.lastSenderName ? `${summary.lastSenderName}: ` : ''}
                    </b>
                    {summary.lastPreview}
                  </div>
                )}

                {isExpanded &&
                  (onSendChatMessage ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <MealChatSection
                        messages={presetMessages}
                        readState={presetReadState}
                        currentUserId={currentUserId}
                        currentUserRole={actorRole}
                        emptyHint="אין הודעות עדיין — כתוב למתאמן למטה לגבי מנה שמורה זו."
                        sectionId={`spot-coach-preset-chat-${m.id}`}
                        onReplyToMessage={(msg) => {
                          lastActivityRef.current = Date.now();
                          setChatEditingMsg(null);
                          setChatReplyToMsg(msg);
                          setComposerFocusNonce((n) => n + 1);
                        }}
                        onEditMessage={(msg) => {
                          lastActivityRef.current = Date.now();
                          setChatReplyToMsg(null);
                          setChatEditingMsg(msg);
                          setComposerFocusNonce((n) => n + 1);
                        }}
                        onDeleteMessage={
                          onDeleteChatMessage
                            ? async (msg) =>
                                onDeleteChatMessage({
                                  traineeId: trainee.id,
                                  targetKind: 'saved_preset',
                                  presetId: m.id,
                                  messageId: msg.id,
                                })
                            : undefined
                        }
                        onJumpToQuotedTarget={(target) => {
                          const targetId = target.itemId;
                          setHighlightedItemId(targetId);
                          const el = document.getElementById(
                            `spot-coach-preset-item-${targetId}`
                          );
                          el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                          setTimeout(() => {
                            setHighlightedItemId((prev) =>
                              prev === targetId ? null : prev
                            );
                          }, 2000);
                        }}
                        onOpenPhoto={(url, all) => {
                          const list = all.length > 0 ? all : [url];
                          const idx = list.indexOf(url);
                          setLightboxImages(list);
                          setLightboxIdx(idx >= 0 ? idx : 0);
                        }}
                      />

                      <MealChatComposer
                        traineeId={trainee.id}
                        senderId={currentUserId}
                        existingChat={presetMessages}
                        replyToMessage={chatReplyToMsg}
                        onClearReplyMessage={() => setChatReplyToMsg(null)}
                        quotedTargets={chatQuotedTargets}
                        onRemoveQuotedTarget={(i) =>
                          setChatQuotedTargets((prev) => prev.filter((_, idx) => idx !== i))
                        }
                        onClearQuotedTargets={() => setChatQuotedTargets([])}
                        editingMessage={chatEditingMsg}
                        onCancelEdit={() => setChatEditingMsg(null)}
                        isCoach
                        promoteSlotOptions={combinedSlots.map((s) => ({
                          ...s,
                          name: s.optionLabel,
                        }))}
                        focusInputNonce={composerFocusNonce}
                        placeholder="כתוב תשובה למתאמן (ניתן לצטט מרכיבים למעלה או לצרף תמונה)..."
                        onInputFocusScroll={() => {
                          lastActivityRef.current = Date.now();
                        }}
                        onSubmitSend={async (payload) => {
                          lastActivityRef.current = Date.now();
                          const res = await onSendChatMessage({
                            traineeId: trainee.id,
                            targetKind: 'saved_preset',
                            presetId: m.id,
                            text: payload.text,
                            photoUrls: payload.photoUrls,
                            quotedTargets: payload.quotedTargets,
                            replyToMessageId: payload.replyToMessageId,
                            clientMessageId: payload.clientMessageId,
                            promoteToSlotId: payload.promoteToSlotId,
                          });
                          if (res.ok && res.promotedOptionText) {
                            setBanner({ msg: 'התשובה נשלחה והמנה קודמה כמומלצת בתפריט ✓' });
                          }
                          return res;
                        }}
                        onSubmitEdit={
                          onEditChatMessage
                            ? async (payload) => {
                                lastActivityRef.current = Date.now();
                                return onEditChatMessage({
                                  traineeId: trainee.id,
                                  targetKind: 'saved_preset',
                                  presetId: m.id,
                                  messageId: payload.messageId,
                                  text: payload.text,
                                });
                              }
                            : undefined
                        }
                      />
                    </div>
                  ) : onReplySavedMeal ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <Textarea
                        size="xs"
                        minRows={1}
                        placeholder="כתוב תשובה / חידוד כמויות למתאמן..."
                        value={replyDrafts[m.id] ?? ''}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          setReplyDrafts((prev) => ({ ...prev, [m.id]: val }));
                        }}
                      />
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <Select
                          size="xs"
                          style={{ flex: '1 1 180px' }}
                          value={promoteSlots[m.id] || ''}
                          onChange={(v) =>
                            setPromoteSlots((prev) => ({ ...prev, [m.id]: v || '' }))
                          }
                          data={slotOptions}
                        />
                        <button
                          type="button"
                          disabled={sendingId === m.id || !(replyDrafts[m.id] || '').trim()}
                          onClick={() => handleLegacySendReply(m.id)}
                          className="btn-volt"
                          style={{
                            height: 44,
                            padding: '0 18px',
                            fontSize: 14,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            cursor: 'pointer',
                            flex: 'none',
                          }}
                        >
                          {sendingId === m.id ? (
                            <Loader2 size={15} className="spot-spinner" />
                          ) : (
                            <Send size={15} />
                          )}
                          <span>שלח מענה</span>
                        </button>
                      </div>
                    </div>
                  ) : null)}
              </div>
            );
          })}
        </div>
      )}

      {onManageToolsAndUnits && (
        <ServingToolsManagerModal
          opened={toolsModalOpen}
          onClose={() => setToolsModalOpen(false)}
          tools={trainee.customServingTools || []}
          customUnits={trainee.customFoodUnits || []}
          onSave={(payload) => onManageToolsAndUnits(trainee.id, payload)}
        />
      )}

      {onCustomFoodsUpdated && (
        <Modal
          opened={customFoodsOpen}
          onClose={() => setCustomFoodsOpen(false)}
          title={`מוצרים אישיים — ${trainee.name}`}
          centered
          size="md"
          zIndex={265}
          styles={{
            content: { borderRadius: 24, maxWidth: 'calc(100vw - 24px)' },
          }}
        >
          <CustomFoodsLibraryPanel
            mode="trainee-inspector"
            actorRole={actorRole}
            traineeId={trainee.id}
            traineeName={trainee.name}
            foods={trainee.customFoods || []}
            onMutated={(res) => onCustomFoodsUpdated(res)}
            title={`מוצרים אישיים של ${trainee.name}`}
            subtitle="תוכל להוסיף מוצר במיוחד למתאמן זה, או לשתף מוצר קיים שלו לשאר המתאמנים שלך."
          />
        </Modal>
      )}

      <ImageLightbox
        images={lightboxImages}
        index={lightboxIdx}
        onIndexChange={setLightboxIdx}
        onClose={() => {
          setLightboxIdx(null);
          setLightboxImages([]);
        }}
        zIndex={360}
        alt="תמונה מצ׳אט מנה שמורה"
      />
    </div>
  );
}
