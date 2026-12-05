'use client';

import React, { useMemo, useState } from 'react';
import { Modal } from '@mantine/core';
import {
  Bell,
  Bookmark,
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
} from '@/lib/mealChat';

export interface NormalizedTraineeNotification {
  id: string;
  kind: 'meal_chat' | 'preset_chat' | 'meal_edit' | 'push';
  title: string;
  body: string;
  timestampIso: string;
  unread: boolean;
  date?: string;
  mealSlotId?: string;
  presetId?: string;
  targetScreen?: TraineePushHistoryEntry['targetScreen'];
  sourceChatKey?: string;
  sourceAlertId?: string;
  highlightMessageId?: string;
  focusChat?: boolean;
}

function findSlotName(trainee: TraineeProfile, slotId?: string): string {
  if (!slotId) return 'ארוחה';
  const allSlots = [
    ...(trainee.workoutTemplate?.meals || []),
    ...(trainee.restTemplate?.meals || []),
  ];
  return allSlots.find((s) => s.id === slotId)?.name || 'ארוחה';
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
      const chatMsgs = getEffectiveMealChat(meal);
      const readState = getEffectiveMealChatReadState(meal);
      const unread = countUnreadChatMessages(chatMsgs, readState, 'trainee');
      const chatKey = `meal:${date}:${slotId}`;

      if (unread > 0) {
        const activeMsgs = chatMsgs.filter((m) => !m.deleted);
        const latestCoachMsg =
          [...activeMsgs]
            .reverse()
            .find((m) => m.senderRole !== 'trainee') ||
          activeMsgs[activeMsgs.length - 1];
        if (latestCoachMsg) {
          activeChatKeys.add(chatKey);
          const slotName = findSlotName(trainee, slotId);
          feed.push({
            id: `chat:${chatKey}`,
            kind: 'meal_chat',
            title: `${latestCoachMsg.senderName || 'המאמן'} · ${slotName} (${date})`,
            body:
              unread > 1
                ? `${unread} הודעות חדשות: ${formatChatMessagePreview(latestCoachMsg, 80)}`
                : formatChatMessagePreview(latestCoachMsg, 95),
            timestampIso: latestCoachMsg.createdAt,
            unread: true,
            date,
            mealSlotId: slotId,
            sourceChatKey: chatKey,
            highlightMessageId: latestCoachMsg.id,
            focusChat: true,
          });
        }
      }

      if (meal.coachEditState?.unreadBanner) {
        const slotName = findSlotName(trainee, slotId);
        const editTs = meal.coachEditState.lastEditedAt || meal.updatedAt || `${date}T12:00:00.000Z`;
        feed.push({
          id: `edit:${date}:${slotId}`,
          kind: 'meal_edit',
          title: `המאמן ${meal.coachEditState.lastCoachName || ''} עדכן את ${slotName}`.trim(),
          body: meal.coachEditState.summaryText || `עודכנו פרטי הארוחה בתאריך ${date}`,
          timestampIso: editTs,
          unread: true,
          date,
          mealSlotId: slotId,
          focusChat: false,
        });
      }
    }
  }

  // 2. Legacy/stored coachMealAlerts (ensuring older coach edits aren't lost after banner removal)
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
    feed.push({
      id: `alert:${alert.id}`,
      kind: 'meal_edit',
      title: `המאמן ${alert.coachName} ערך את ${alert.mealSlotName}`,
      body: alert.summaryText || `בתאריך ${alert.date}`,
      timestampIso: alert.editedAt,
      unread: true,
      date: alert.date,
      mealSlotId: alert.mealSlotId,
      sourceAlertId: alert.id,
      focusChat: false,
    });
  }

  // 3. Unread chat threads on Saved Meal Presets
  for (const preset of trainee.savedMeals || []) {
    const msgs = getEffectivePresetChat(preset);
    const readState = getEffectivePresetChatReadState(preset);
    const unread = countUnreadChatMessages(msgs, readState, 'trainee');
    if (unread <= 0) continue;
    const chatKey = `preset:${preset.id}`;
    const activeMsgs = msgs.filter((m) => !m.deleted);
    const latestCoachMsg =
      [...activeMsgs].reverse().find((m) => m.senderRole !== 'trainee') ||
      activeMsgs[activeMsgs.length - 1];
    if (!latestCoachMsg) continue;
    activeChatKeys.add(chatKey);
    feed.push({
      id: `chat:${chatKey}`,
      kind: 'preset_chat',
      title: `${latestCoachMsg.senderName || 'המאמן'} · ${preset.title}`,
      body:
        unread > 1
          ? `${unread} הודעות חדשות: ${formatChatMessagePreview(latestCoachMsg, 80)}`
          : formatChatMessagePreview(latestCoachMsg, 95),
      timestampIso: latestCoachMsg.createdAt,
      unread: true,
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
    const slotName = older.mealSlotName || findSlotName(trainee, older.mealSlotId);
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
      focusChat: true,
    });
  }

  // 5. Push history (deduped against live unread chats & alerts so there are zero double rows)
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

    feed.push({
      id: `push:${entry.id}`,
      kind: 'push',
      title: entry.title || 'התראה חדשה',
      body: entry.body || '',
      timestampIso: entry.sentAt,
      unread: !entry.readAt,
      date: entry.targetDate,
      mealSlotId: entry.targetMealSlotId,
      presetId: entry.presetId,
      targetScreen: entry.targetScreen,
      sourceChatKey: entry.sourceChatKey,
      sourceAlertId: entry.sourceAlertId,
      focusChat: entry.targetScreen === 'saved-meals' || Boolean(entry.sourceChatKey),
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
    focusChat?: boolean;
    highlightMessageId?: string;
    alertId?: string;
  }) => Promise<void> | void;
  onOpenSavedPresetChat: (params: {
    presetId: string;
    focusChat?: boolean;
  }) => void;
  onOpenSection?: (
    section: 'journal' | 'metrics' | 'profile',
    date?: string
  ) => void;
  onMarkAllRead?: () => Promise<void> | void;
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
}: TraineeNotificationsSheetProps) {
  const [markingAll, setMarkingAll] = useState(false);
  const [openingItemId, setOpeningItemId] = useState<string | null>(null);

  const { items, unreadCount } = useMemo(
    () => buildTraineeNotificationFeed(trainee, olderUnreadChatAlerts),
    [trainee, olderUnreadChatAlerts]
  );

  const handleItemClick = async (item: NormalizedTraineeNotification) => {
    setOpeningItemId(item.id);
    try {
      if (item.presetId || item.targetScreen === 'saved-meals') {
        onClose();
        onOpenSavedPresetChat({
          presetId: item.presetId || '',
          focusChat: item.focusChat ?? true,
        });
        return;
      }
      if (item.date && item.mealSlotId) {
        await onOpenMealChat({
          date: item.date,
          mealSlotId: item.mealSlotId,
          focusChat: item.focusChat ?? true,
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
        onClose();
        onOpenSection?.(item.targetScreen, item.date);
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
              const IconComp =
                item.kind === 'meal_chat'
                  ? MessageSquare
                  : item.kind === 'preset_chat'
                  ? Bookmark
                  : item.kind === 'meal_edit'
                  ? Utensils
                  : Sparkles;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={Boolean(openingItemId)}
                  onClick={() => void handleItemClick(item)}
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
                    {item.timestampIso && (
                      <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 4 }}>
                        {formatNotifTimestamp(item.timestampIso)}
                      </div>
                    )}
                  </div>
                  <ChevronLeft size={16} color="var(--text-3)" style={{ flexShrink: 0 }} />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
