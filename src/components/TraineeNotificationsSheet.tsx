'use client';

import React, { useMemo, useState } from 'react';
import { Modal } from '@mantine/core';
import {
  Bell,
  Bot,
  Bookmark,
  Check,
  CheckCheck,
  ChevronLeft,
  Loader2,
  MessageSquare,
  Sparkles,
  Utensils,
} from 'lucide-react';
import {
  OlderUnreadChatAlert,
  TraineeProfile,
  TraineePushHistoryEntry,
} from '@/types/nutrition';
import {
  countUnreadChatMessages,
  formatChatMessagePreview,
  getEffectiveMealChat,
  getEffectiveMealChatReadState,
  getEffectivePresetChat,
  getEffectivePresetChatReadState,
  LEGACY_NOTIFICATION_BASELINE_ISO,
} from '@/lib/mealChat';
import { resolveTraineeMealSlotLabel } from '@/lib/mealSlots';
import { AGENT_GUIDE_SHORT, AGENT_GUIDE_TITLE } from '@/lib/agentGuide';

export interface NormalizedTraineeNotification {
  id: string;
  kind: 'meal_chat' | 'preset_chat' | 'meal_edit' | 'push' | 'agent_guide';
  title: string;
  body: string;
  timestampIso: string;
  unread: boolean;
  date?: string;
  mealSlotId?: string;
  dayType?: 'workout' | 'rest';
  presetId?: string;
  targetScreen?: TraineePushHistoryEntry['targetScreen'];
  sourceChatKey?: string;
  sourceAlertId?: string;
  pushHistoryId?: string;
  mealEditKey?: { date: string; mealSlotId: string };
  highlightMessageId?: string;
  focusChat?: boolean;
  focusCoachEdits?: boolean;
  /** agent_guide: the connection prompt version this notice is about */
  agentGuideVersion?: number;
}

function findSlotName(trainee: TraineeProfile, slotId?: string, date?: string): string {
  if (!slotId) return 'ארוחה';
  return resolveTraineeMealSlotLabel(trainee, slotId, {
    date,
    fallbackName: 'ארוחה',
  });
}

function toIsraelDateFromIso(iso?: string): string | undefined {
  if (!iso) return undefined;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return undefined;
  try {
    return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  } catch {
    return undefined;
  }
}

function formatNotifTimestamp(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  try {
    const dt = new Date(ts);
    const now = new Date();
    const sameDay =
      dt.toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }) ===
      now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
    const time = dt.toLocaleTimeString('he-IL', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Jerusalem',
    });
    if (sameDay) return `היום · ${time}`;
    const dayStr = dt.toLocaleDateString('he-IL', {
      day: 'numeric',
      month: 'numeric',
      timeZone: 'Asia/Jerusalem',
    });
    return `${dayStr} · ${time}`;
  } catch {
    return '';
  }
}

/**
 * Pure, deduplicated notification feed builder shared by the Bell badge and TraineeNotificationsSheet.
 * Runs 100% client-side in memory (0 FOT).
 */
export function buildTraineeNotificationFeed(
  trainee: TraineeProfile,
  olderUnreadChatAlerts: OlderUnreadChatAlert[] = []
): { items: NormalizedTraineeNotification[]; unreadCount: number } {
  const activeChatKeys = new Set<string>();
  const activeAlertIds = new Set<string>();
  const feed: NormalizedTraineeNotification[] = [];

  // 1. In-memory recent meal chats & unread coach edits
  for (const [date, day] of Object.entries(trainee.logs || {})) {
    for (const [slotId, meal] of Object.entries(day?.meals || {})) {
      if (!meal) continue;
      const chatMsgs = getEffectiveMealChat(meal, { date, trainee });
      const readState = getEffectiveMealChatReadState(meal, chatMsgs);
      const unread = countUnreadChatMessages(chatMsgs, readState, 'trainee');
      const chatKey = `meal:${date}:${slotId}`;

      if (unread > 0) {
        const activeMsgs = chatMsgs.filter((m) => !m.deleted);
        const latestCoachMsg =
          [...activeMsgs]
            .reverse()
            .find((m) => m.senderRole !== 'trainee') ||
          activeMsgs[activeMsgs.length - 1];
        const isPreBaselineLegacyOnly =
          !Array.isArray(meal.chat) &&
          (!latestCoachMsg?.createdAt ||
            latestCoachMsg.createdAt < LEGACY_NOTIFICATION_BASELINE_ISO);
        if (latestCoachMsg) {
          activeChatKeys.add(chatKey);
          const slotName = findSlotName(trainee, slotId, date);
          feed.push({
            id: `chat:${chatKey}`,
            kind: 'meal_chat',
            title: `${latestCoachMsg.senderName || 'המאמן'} · ${slotName} (${date})`,
            body:
              !isPreBaselineLegacyOnly && unread > 1
                ? `${unread} הודעות חדשות: ${formatChatMessagePreview(latestCoachMsg, 80)}`
                : formatChatMessagePreview(latestCoachMsg, 95),
            timestampIso: latestCoachMsg.createdAt,
            unread: !isPreBaselineLegacyOnly,
            date,
            mealSlotId: slotId,
            sourceChatKey: chatKey,
            highlightMessageId: latestCoachMsg.id,
            focusChat: true,
          });
        }
      }

      if (meal.coachEditState?.unreadBanner) {
        const slotName = findSlotName(trainee, slotId, date);
        const editTs =
          meal.coachEditState.lastEditedAt || meal.updatedAt || `${date}T12:00:00.000Z`;
        const isNewEdit = !editTs || editTs >= LEGACY_NOTIFICATION_BASELINE_ISO;
        if (isNewEdit) {
          feed.push({
            id: `edit:${date}:${slotId}`,
            kind: 'meal_edit',
            title: `המאמן ${meal.coachEditState.lastCoachName || ''} עדכן את ${slotName}`.trim(),
            body: meal.coachEditState.summaryText || `עודכנו פרטי הארוחה בתאריך ${date}`,
            timestampIso: editTs,
            unread: true,
            date,
            mealSlotId: slotId,
            mealEditKey: { date, mealSlotId: slotId },
            focusChat: false,
            focusCoachEdits: true,
          });
        }
      }
    }
  }

  // 2. Legacy/stored coachMealAlerts (preserve visible history, do not mark pre-baseline/shown alerts unread)
  for (const alert of trainee.coachMealAlerts || []) {
    if (!alert || alert.dismissed) continue;
    activeAlertIds.add(alert.id);
    const alreadyInLogsEdit = feed.some(
      (f) =>
        f.kind === 'meal_edit' &&
        f.date === alert.date &&
        f.mealSlotId === alert.mealSlotId
    );
    if (alreadyInLogsEdit) continue;
    const isPreBaselineOrShown =
      Boolean(alert.shownOnJournalVisit) ||
      Boolean(alert.editedAt && alert.editedAt < LEGACY_NOTIFICATION_BASELINE_ISO);
    feed.push({
      id: `alert:${alert.id}`,
      kind: 'meal_edit',
      title: `המאמן ${alert.coachName} ערך את ${alert.mealSlotName}`,
      body: alert.summaryText || `בתאריך ${alert.date}`,
      timestampIso: alert.editedAt,
      unread: !isPreBaselineOrShown,
      date: alert.date,
      mealSlotId: alert.mealSlotId,
      sourceAlertId: alert.id,
      mealEditKey:
        alert.date && alert.mealSlotId
          ? { date: alert.date, mealSlotId: alert.mealSlotId }
          : undefined,
      focusChat: false,
      focusCoachEdits: true,
    });
  }

  // 3. Unread chat threads on Saved Meal Presets
  for (const preset of trainee.savedMeals || []) {
    const msgs = getEffectivePresetChat(preset, trainee);
    const readState = getEffectivePresetChatReadState(preset, msgs);
    const unread = countUnreadChatMessages(msgs, readState, 'trainee');
    if (unread <= 0) continue;
    const chatKey = `preset:${preset.id}`;
    const activeMsgs = msgs.filter((m) => !m.deleted);
    const latestCoachMsg =
      [...activeMsgs].reverse().find((m) => m.senderRole !== 'trainee') ||
      activeMsgs[activeMsgs.length - 1];
    if (!latestCoachMsg) continue;
    const isPreBaselineLegacyReply =
      !Array.isArray(preset.chat) &&
      Boolean(
        latestCoachMsg.createdAt &&
          latestCoachMsg.createdAt < LEGACY_NOTIFICATION_BASELINE_ISO
      );
    activeChatKeys.add(chatKey);
    feed.push({
      id: `chat:${chatKey}`,
      kind: 'preset_chat',
      title: `${latestCoachMsg.senderName || 'המאמן'} · ${preset.title}`,
      body:
        !isPreBaselineLegacyReply && unread > 1
          ? `${unread} הודעות חדשות: ${formatChatMessagePreview(latestCoachMsg, 80)}`
          : formatChatMessagePreview(latestCoachMsg, 95),
      timestampIso: latestCoachMsg.createdAt,
      unread: !isPreBaselineLegacyReply,
      presetId: preset.id,
      targetScreen: 'saved-meals',
      sourceChatKey: chatKey,
      highlightMessageId: latestCoachMsg.id,
      focusChat: true,
    });
  }

  // 4. Older (>14d) unread chat metadata returned on boot
  for (const older of olderUnreadChatAlerts) {
    if (!older?.date || !older?.mealSlotId) continue;
    const chatKey = `meal:${older.date}:${older.mealSlotId}`;
    if (activeChatKeys.has(chatKey)) continue;
    activeChatKeys.add(chatKey);
    const slotName = older.mealSlotName || findSlotName(trainee, older.mealSlotId, older.date);
    feed.push({
      id: `older:${chatKey}`,
      kind: 'meal_chat',
      title: `${older.lastSenderName || 'המאמן'} · ${slotName} (${older.date})`,
      body: older.lastPreview || 'הודעה חדשה בצ׳אט',
      timestampIso: older.lastAt,
      unread: true,
      date: older.date,
      mealSlotId: older.mealSlotId,
      sourceChatKey: chatKey,
      highlightMessageId: older.lastMessageId,
      focusChat: true,
    });
  }

  // 5. Push history (deduped against live unread chats & alerts; legacy pushes before rollout stay visible as read)
  for (const entry of trainee.pushHistory || []) {
    if (!entry) continue;
    if (entry.sourceChatKey && activeChatKeys.has(entry.sourceChatKey) && !entry.readAt) {
      continue;
    }
    if (entry.sourceAlertId && activeAlertIds.has(entry.sourceAlertId) && !entry.readAt) {
      continue;
    }
    if (
      !entry.readAt &&
      entry.presetId &&
      activeChatKeys.has(`preset:${entry.presetId}`)
    ) {
      continue;
    }
    if (
      !entry.readAt &&
      entry.targetMealSlotId &&
      entry.targetDate &&
      activeChatKeys.has(`meal:${entry.targetDate}:${entry.targetMealSlotId}`)
    ) {
      continue;
    }

    const isPreBaselineLegacyPush =
      !entry.readAt &&
      Boolean(entry.sentAt && entry.sentAt < LEGACY_NOTIFICATION_BASELINE_ISO);
    const isUnread = Boolean(!entry.readAt && !isPreBaselineLegacyPush);
    const resolvedDate =
      entry.targetDate ||
      (entry.targetMealSlotId || entry.targetScreen === 'meal' || entry.targetScreen === 'journal'
        ? toIsraelDateFromIso(entry.sentAt)
        : undefined);
    const isMealChatPush = Boolean(entry.sourceChatKey || entry.focusChat);

    feed.push({
      id: `push:${entry.id}`,
      kind: 'push',
      title: entry.title || 'התראה חדשה',
      body: entry.body || '',
      timestampIso: entry.sentAt,
      unread: isUnread,
      date: resolvedDate,
      mealSlotId: entry.targetMealSlotId,
      dayType: entry.targetDayType,
      presetId: entry.presetId,
      targetScreen: entry.targetScreen,
      sourceChatKey: entry.sourceChatKey,
      sourceAlertId: entry.sourceAlertId,
      pushHistoryId: entry.id,
      mealEditKey:
        !isMealChatPush && resolvedDate && entry.targetMealSlotId
          ? { date: resolvedDate, mealSlotId: entry.targetMealSlotId }
          : undefined,
      focusChat: entry.targetScreen === 'saved-meals' || isMealChatPush,
      focusCoachEdits: Boolean(
        !isMealChatPush && (entry.targetScreen === 'meal' || entry.targetMealSlotId || entry.sourceAlertId)
      ),
    });
  }

  // 6. A connected agent still has an older connection prompt (derived by the server, src/lib/agentGuide.ts)
  if (trainee.agentGuideNotice) {
    feed.push({
      id: `agent-guide:${trainee.agentGuideNotice.version}`,
      kind: 'agent_guide',
      title: AGENT_GUIDE_TITLE,
      body: AGENT_GUIDE_SHORT,
      timestampIso: trainee.agentGuideNotice.at,
      unread: true,
      targetScreen: 'profile',
      agentGuideVersion: trainee.agentGuideNotice.version,
    });
  }

  feed.sort((a, b) => {
    if (a.unread !== b.unread) return a.unread ? -1 : 1;
    return (b.timestampIso || '').localeCompare(a.timestampIso || '');
  });

  const sliced = feed.slice(0, 60);
  const unreadCount = sliced.filter((x) => x.unread).length;
  return { items: sliced, unreadCount };
}

interface TraineeNotificationsSheetProps {
  opened: boolean;
  onClose: () => void;
  trainee: TraineeProfile;
  olderUnreadChatAlerts?: OlderUnreadChatAlert[];
  isCoachPreview?: boolean;
  onOpenMealChat: (params: {
    date: string;
    mealSlotId: string;
    dayType?: 'workout' | 'rest';
    focusChat?: boolean;
    focusCoachEdits?: boolean;
    highlightMessageId?: string;
    alertId?: string;
  }) => Promise<void> | void;
  onOpenSavedPresetChat: (params: {
    presetId: string;
    focusChat?: boolean;
    highlightMessageId?: string;
  }) => void;
  onOpenSection?: (
    section: 'journal' | 'metrics' | 'profile',
    date?: string,
    focus?: 'agents'
  ) => Promise<void> | void;
  onMarkAllRead?: () => Promise<void> | void;
  onMarkSingleRead?: (item: NormalizedTraineeNotification) => Promise<void> | void;
}

export function TraineeNotificationsSheet({
  opened,
  onClose,
  trainee,
  olderUnreadChatAlerts = [],
  isCoachPreview = false,
  onOpenMealChat,
  onOpenSavedPresetChat,
  onOpenSection,
  onMarkAllRead,
  onMarkSingleRead,
}: TraineeNotificationsSheetProps) {
  const [markingAll, setMarkingAll] = useState(false);
  const [markingItemId, setMarkingItemId] = useState<string | null>(null);
  const [openingItemId, setOpeningItemId] = useState<string | null>(null);

  const { items, unreadCount } = useMemo(
    () => buildTraineeNotificationFeed(trainee, olderUnreadChatAlerts),
    [trainee, olderUnreadChatAlerts]
  );

  const handleMarkSingle = async (item: NormalizedTraineeNotification) => {
    if (isCoachPreview || !item.unread || !onMarkSingleRead || markingItemId) return;
    setMarkingItemId(item.id);
    try {
      await onMarkSingleRead(item);
    } finally {
      setMarkingItemId(null);
    }
  };

  const handleItemClick = async (item: NormalizedTraineeNotification) => {
    if (openingItemId) return;
    setOpeningItemId(item.id);
    try {
      // The agent notice stays until the instructions are copied (or it is dismissed): opening it is not doing it.
      if (!isCoachPreview && item.unread && onMarkSingleRead && item.kind !== 'agent_guide') {
        void onMarkSingleRead(item);
      }
      if (item.presetId || item.targetScreen === 'saved-meals') {
        onClose();
        onOpenSavedPresetChat({
          presetId: item.presetId || '',
          focusChat: item.focusChat ?? true,
          highlightMessageId: item.highlightMessageId,
        });
        return;
      }
      if (item.mealSlotId) {
        const targetDate =
          item.date ||
          toIsraelDateFromIso(item.timestampIso) ||
          new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
        await onOpenMealChat({
          date: targetDate,
          mealSlotId: item.mealSlotId,
          ...(item.dayType ? { dayType: item.dayType } : {}),
          focusChat: item.focusChat ?? false,
          focusCoachEdits: item.focusCoachEdits ?? !item.focusChat,
          highlightMessageId: item.highlightMessageId,
          alertId: item.sourceAlertId,
        });
        onClose();
        return;
      }
      if (
        item.targetScreen === 'metrics' ||
        item.targetScreen === 'profile' ||
        item.targetScreen === 'journal'
      ) {
        await onOpenSection?.(item.targetScreen, item.date, item.kind === 'agent_guide' ? 'agents' : undefined);
        onClose();
        return;
      }
      if (item.date) {
        await onOpenSection?.('journal', item.date);
        onClose();
        return;
      }
      onClose();
    } finally {
      setOpeningItemId(null);
    }
  };

  const handleMarkAll = async () => {
    if (isCoachPreview || !onMarkAllRead || markingAll || unreadCount === 0) return;
    setMarkingAll(true);
    try {
      await onMarkAllRead();
    } finally {
      setMarkingAll(false);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      centered
      size="md"
      radius="lg"
      zIndex={300}
      overlayProps={{ backgroundOpacity: 0.72, blur: 5 }}
      styles={{
        content: {
          maxWidth: 'calc(100vw - 24px)',
          maxHeight: '85dvh',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 24,
        },
        body: {
          overflowY: 'auto',
          overflowX: 'clip',
          overscrollBehavior: 'contain',
          paddingTop: 4,
        },
      }}
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Bell size={18} color="var(--accent)" />
          <span style={{ fontWeight: 800, fontSize: 16 }}>מרכז התראות והודעות</span>
          {unreadCount > 0 && (
            <span
              className="num-mono"
              style={{
                padding: '2px 8px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 800,
                background: 'var(--accent)',
                color: '#050608',
              }}
            >
              {unreadCount} חדשות
            </span>
          )}
        </div>
      }
    >
      <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {unreadCount > 0 && onMarkAllRead && !isCoachPreview && (
          <button
            type="button"
            disabled={markingAll}
            onClick={() => void handleMarkAll()}
            className="btn-surface"
            style={{
              alignSelf: 'flex-start',
              height: 34,
              padding: '0 12px',
              borderRadius: 999,
              fontSize: 12.5,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              cursor: markingAll ? 'wait' : 'pointer',
              borderColor: 'var(--line-2)',
              color: 'var(--accent-volt)',
            }}
          >
            {markingAll ? (
              <Loader2 size={13} className="spot-spinner" />
            ) : (
              <CheckCheck size={14} />
            )}
            <span>סמן הכל כנקרא</span>
          </button>
        )}

        {items.length === 0 ? (
          <div
            style={{
              padding: '28px 14px',
              textAlign: 'center',
              color: 'var(--text-3)',
              fontSize: 13.5,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <Bell size={26} style={{ opacity: 0.4 }} />
            <span>אין התראות או הודעות חדשות כרגע.</span>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {items.map((item) => {
              const isBusy = openingItemId === item.id;
              const isMarkingThis = markingItemId === item.id;
              const IconComp =
                item.kind === 'meal_chat'
                  ? MessageSquare
                  : item.kind === 'preset_chat'
                  ? Bookmark
                  : item.kind === 'meal_edit'
                  ? Utensils
                  : item.kind === 'agent_guide'
                  ? Bot
                  : Sparkles;
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  aria-disabled={Boolean(openingItemId)}
                  onClick={() => void handleItemClick(item)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void handleItemClick(item);
                    }
                  }}
                  style={{
                    width: '100%',
                    textAlign: 'right',
                    background: item.unread ? 'var(--surface-2)' : 'var(--card)',
                    border: item.unread
                      ? '1px solid var(--accent-soft)'
                      : '1px solid var(--line)',
                    borderRadius: 18,
                    padding: '11px 13px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    cursor: openingItemId ? 'wait' : 'pointer',
                    fontFamily: 'inherit',
                    opacity: openingItemId && !isBusy ? 0.65 : 1,
                  }}
                >
                  <span
                    aria-hidden
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 12,
                      background: item.unread
                        ? 'rgba(204, 255, 0, 0.14)'
                        : 'var(--fill-1)',
                      color: item.unread ? 'var(--accent-volt)' : 'var(--text-2)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    {isBusy ? (
                      <Loader2 size={16} className="spot-spinner" />
                    ) : (
                      <IconComp size={16} />
                    )}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        justifyContent: 'space-between',
                      }}
                    >
                      <span
                        style={{
                          fontSize: 13.5,
                          fontWeight: item.unread ? 800 : 600,
                          color: 'var(--text)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {item.title}
                      </span>
                      {item.unread && (
                        <span
                          aria-label="לא נקרא"
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: 99,
                            background: 'var(--accent)',
                            flexShrink: 0,
                          }}
                        />
                      )}
                    </div>
                    {item.body && (
                      <div
                        style={{
                          fontSize: 12.5,
                          color: 'var(--text-2)',
                          marginTop: 2,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                        }}
                      >
                        {item.body}
                      </div>
                    )}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        marginTop: 5,
                        flexWrap: 'wrap',
                      }}
                    >
                      {item.timestampIso ? (
                        <span style={{ fontSize: 11, color: 'var(--text-3)' }}>
                          {formatNotifTimestamp(item.timestampIso)}
                        </span>
                      ) : (
                        <span />
                      )}
                      {item.unread && !isCoachPreview && onMarkSingleRead && (
                        <button
                          type="button"
                          disabled={Boolean(markingItemId)}
                          aria-label={`סמן כנקרא: ${item.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleMarkSingle(item);
                          }}
                          style={{
                            height: 24,
                            padding: '0 8px',
                            borderRadius: 999,
                            border: '1px solid var(--line-2)',
                            background: 'var(--card)',
                            color: 'var(--accent-volt)',
                            fontSize: 11,
                            fontWeight: 700,
                            fontFamily: 'inherit',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            cursor: markingItemId ? 'wait' : 'pointer',
                            flexShrink: 0,
                          }}
                        >
                          {isMarkingThis ? (
                            <Loader2 size={11} className="spot-spinner" />
                          ) : (
                            <Check size={11} />
                          )}
                          <span>סמן כנקרא</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <ChevronLeft size={16} color="var(--text-3)" style={{ flexShrink: 0 }} />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
