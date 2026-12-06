'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCheck,
  ChevronUp,
  Copy,
  CornerUpLeft,
  Edit3,
  MessageSquare,
  MoreVertical,
  Reply,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  MealChatMessage,
  MealChatQuotedTarget,
  MealChatReadState,
  UserRole,
} from '@/types/nutrition';
import {
  countActiveChatPhotosBySender,
  DELETED_CHAT_MESSAGE_PLACEHOLDER,
  formatChatMessagePreview,
  MAX_CHAT_PHOTOS_PER_USER_PER_THREAD,
} from '@/lib/mealChat';
import {
  anchorFromPointerEvent,
  WhatsAppContextMenu,
  type WhatsAppContextMenuAnchor,
  type WhatsAppContextMenuItem,
} from './WhatsAppContextMenu';

interface MealChatSectionProps {
  messages: MealChatMessage[];
  readState?: MealChatReadState;
  currentUserId: string;
  currentUserRole: UserRole;
  isCoachPreview?: boolean;
  onReplyToMessage: (msg: MealChatMessage) => void;
  onEditMessage?: (msg: MealChatMessage) => void;
  onDeleteMessage?: (msg: MealChatMessage) => Promise<{ ok: boolean; error?: string }>;
  onJumpToQuotedTarget?: (target: MealChatQuotedTarget) => void;
  onOpenPhoto?: (url: string, allUrls: string[]) => void;
  highlightMessageId?: string | null;
  emptyHint?: string;
  sectionId?: string;
  onCollapse?: () => void;
  composer?: React.ReactNode;
}

function formatMessageTimeIl(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleTimeString('he-IL', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Jerusalem',
    });
  } catch {
    return '';
  }
}

function isInteractiveTouchTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('button, a, img, input, textarea, select, label'));
}

export function MealChatSection({
  messages,
  readState,
  currentUserId,
  currentUserRole,
  isCoachPreview = false,
  onReplyToMessage,
  onEditMessage,
  onDeleteMessage,
  onJumpToQuotedTarget,
  onOpenPhoto,
  highlightMessageId,
  emptyHint = 'אין הודעות עדיין — כתוב למאמן למטה כדי לשאול על המנה או המרכיבים.',
  sectionId = 'spot-meal-chat-section',
  onCollapse,
  composer,
}: MealChatSectionProps) {
  const [contextState, setContextState] = useState<{
    msg: MealChatMessage;
    anchor?: WhatsAppContextMenuAnchor;
  } | null>(null);
  const contextMsg = contextState?.msg || null;
  const [pulsingMsgId, setPulsingMsgId] = useState<string | null>(null);
  const [swipeOffsets, setSwipeOffsets] = useState<Record<string, number>>({});
  const [deletingMsgId, setDeletingMsgId] = useState<string | null>(null);

  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gestureRef = useRef<{
    msg: MealChatMessage;
    pointerId: number;
    startX: number;
    startY: number;
    lockedAxis: 'x' | 'y' | null;
    triggeredReply: boolean;
  } | null>(null);

  const myUsedPhotos = useMemo(
    () => countActiveChatPhotosBySender(messages, currentUserId),
    [messages, currentUserId]
  );

  useEffect(() => {
    if (!highlightMessageId) return;
    setPulsingMsgId(highlightMessageId);
    const el = document.getElementById(`spot-chat-msg-${highlightMessageId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const timer = setTimeout(() => {
      setPulsingMsgId((prev) => (prev === highlightMessageId ? null : prev));
    }, 1800);
    return () => clearTimeout(timer);
  }, [highlightMessageId]);

  const jumpToMessage = (messageId: string) => {
    const el = document.getElementById(`spot-chat-msg-${messageId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setPulsingMsgId(messageId);
      setTimeout(() => {
        setPulsingMsgId((prev) => (prev === messageId ? null : prev));
      }, 1500);
    }
  };

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handlePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    msg: MealChatMessage
  ) => {
    if (msg.deleted) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (isInteractiveTouchTarget(e.target)) return;

    const winW = typeof window !== 'undefined' ? window.innerWidth : 400;
    const isNearScreenEdge = e.clientX < 24 || e.clientX > winW - 24;

    gestureRef.current = {
      msg,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lockedAxis: isNearScreenEdge ? 'y' : null,
      triggeredReply: false,
    };

    cancelLongPress();
    if (e.pointerType !== 'mouse') {
      const startX = e.clientX;
      const startY = e.clientY;
      longPressTimerRef.current = setTimeout(() => {
        if (gestureRef.current && gestureRef.current.msg.id === msg.id) {
          gestureRef.current.lockedAxis = 'y';
          setContextState({ msg, anchor: { x: startX, y: startY } });
        }
      }, 480);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      cancelLongPress();
    }
    if (!g.lockedAxis) {
      if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) {
        g.lockedAxis = 'y';
        return;
      }
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        g.lockedAxis = 'x';
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }
    }
    if (g.lockedAxis === 'x') {
      const clamped = Math.max(-58, Math.min(58, dx));
      setSwipeOffsets((prev) => ({ ...prev, [g.msg.id]: clamped }));
      if (Math.abs(clamped) >= 44 && !g.triggeredReply) {
        g.triggeredReply = true;
      }
    }
  };

  const finishSwipe = (e: React.PointerEvent<HTMLDivElement>) => {
    cancelLongPress();
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const shouldReply = g.triggeredReply;
    const msg = g.msg;
    gestureRef.current = null;
    setSwipeOffsets((prev) => {
      if (!(msg.id in prev)) return prev;
      const next = { ...prev };
      delete next[msg.id];
      return next;
    });
    if (shouldReply) {
      onReplyToMessage(msg);
    }
  };

  const contextMenuItems = useMemo<WhatsAppContextMenuItem[]>(() => {
    if (!contextMsg || contextMsg.deleted) return [];
    const items: WhatsAppContextMenuItem[] = [
      {
        id: 'reply',
        label: 'הגב',
        icon: <Reply size={16} />,
        onSelect: () => onReplyToMessage(contextMsg),
      },
    ];
    if (contextMsg.text?.trim()) {
      items.push({
        id: 'copy',
        label: 'העתק טקסט',
        icon: <Copy size={16} />,
        onSelect: () => {
          void navigator.clipboard?.writeText(contextMsg.text);
        },
      });
    }
    if (contextMsg.senderId === currentUserId) {
      if (onEditMessage) {
        items.push({
          id: 'edit',
          label: 'ערוך',
          icon: <Edit3 size={16} />,
          onSelect: () => onEditMessage(contextMsg),
        });
      }
      if (onDeleteMessage) {
        items.push({
          id: 'delete',
          label: 'מחק הודעה',
          icon: <Trash2 size={16} />,
          danger: true,
          disabled: deletingMsgId === contextMsg.id,
          onSelect: async () => {
            setDeletingMsgId(contextMsg.id);
            try {
              await onDeleteMessage(contextMsg);
            } finally {
              setDeletingMsgId(null);
            }
          },
        });
      }
    }
    return items;
  }, [contextMsg, currentUserId, deletingMsgId, onDeleteMessage, onEditMessage, onReplyToMessage]);

  const viewerIsTraineeSide = currentUserRole === 'trainee' && !isCoachPreview;

  return (
    <section
      id={sectionId}
      aria-label="צ׳אט מול המאמן"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '12px 12px 14px',
        borderRadius: 20,
        background: 'var(--surface-2)',
        border: '1px solid var(--line)',
        overflowX: 'clip',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700 }}>
          <MessageSquare size={15} color="var(--accent)" />
          <span>שיחה מול המאמן ({messages.filter((m) => !m.deleted).length})</span>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {myUsedPhotos > 0 && (
            <span
              className="num-mono"
              style={{
                fontSize: 11,
                fontWeight: 700,
                color: 'var(--text-3)',
              }}
            >
              תמונות שלי: {myUsedPhotos}/{MAX_CHAT_PHOTOS_PER_USER_PER_THREAD}
            </span>
          )}
          {onCollapse && (
            <button
              type="button"
              aria-label="כווץ שיחה מול מאמן"
              title="כווץ שיחה"
              onClick={(e) => {
                e.stopPropagation();
                onCollapse();
              }}
              style={{
                width: 28,
                height: 28,
                borderRadius: 999,
                border: '1px solid var(--line)',
                background: 'var(--card)',
                color: 'var(--text-2)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              <ChevronUp size={15} />
            </button>
          )}
        </div>
      </div>

      {messages.length === 0 ? (
        <div
          style={{
            padding: '10px 6px',
            fontSize: 12.5,
            color: 'var(--text-3)',
            textAlign: 'center',
          }}
        >
          {emptyHint}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {messages.map((msg) => {
            const isCoachSender = msg.senderRole === 'coach' || msg.senderRole === 'admin';
            const isMine = msg.senderId === currentUserId || (viewerIsTraineeSide ? !isCoachSender : isCoachSender);
            const offset = swipeOffsets[msg.id] || 0;
            const isPulsing = pulsingMsgId === msg.id;

            const isReadByRecipient = viewerIsTraineeSide
              ? Boolean(readState?.coachLastReadAt && readState.coachLastReadAt >= msg.createdAt)
              : Boolean(readState?.traineeLastReadAt && readState.traineeLastReadAt >= msg.createdAt);

            return (
              <div
                key={msg.id}
                id={`spot-chat-msg-${msg.id}`}
                style={{
                  position: 'relative',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: isMine ? 'flex-start' : 'flex-end',
                  overflowX: 'clip',
                }}
              >
                {Math.abs(offset) > 10 && (
                  <div
                    aria-hidden
                    style={{
                      position: 'absolute',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      ...(offset > 0 ? { left: 6 } : { right: 6 }),
                      color: 'var(--accent)',
                      opacity: Math.min(1, Math.abs(offset) / 44),
                    }}
                  >
                    <CornerUpLeft size={16} />
                  </div>
                )}

                <div
                  onPointerDown={(e) => handlePointerDown(e, msg)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={finishSwipe}
                  onPointerCancel={finishSwipe}
                  onContextMenu={(e) => {
                    if (msg.deleted) return;
                    e.preventDefault();
                    setContextState({ msg, anchor: { x: e.clientX, y: e.clientY } });
                  }}
                  style={{
                    maxWidth: '88%',
                    minWidth: 112,
                    padding: '9px 12px 7px',
                    borderRadius: 16,
                    borderTopRightRadius: isMine ? 4 : 16,
                    borderTopLeftRadius: !isMine ? 4 : 16,
                    background: msg.deleted
                      ? 'var(--card)'
                      : isCoachSender
                      ? 'color-mix(in srgb, var(--accent) 12%, var(--card))'
                      : 'var(--card)',
                    border: isPulsing
                      ? '1.5px solid var(--accent-volt)'
                      : isCoachSender && !msg.deleted
                      ? '1px solid color-mix(in srgb, var(--accent) 34%, var(--line))'
                      : '1px solid var(--line)',
                    transform: offset !== 0 ? `translateX(${offset}px)` : undefined,
                    transition:
                      offset !== 0
                        ? 'none'
                        : 'transform 160ms ease, border-color 220ms ease',
                    touchAction: 'pan-y',
                    WebkitTouchCallout: 'none',
                    userSelect: 'none',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                  }}
                >
                  {msg.deleted ? (
                    <span
                      style={{
                        fontSize: 12.5,
                        fontStyle: 'italic',
                        color: 'var(--text-3)',
                      }}
                    >
                      {DELETED_CHAT_MESSAGE_PLACEHOLDER}
                    </span>
                  ) : (
                    <>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 800,
                            color: isCoachSender ? 'var(--accent)' : 'var(--text-2)',
                          }}
                        >
                          {isCoachSender ? `נענה ע״י ${msg.senderName}` : msg.senderName}
                        </span>
                        <button
                          type="button"
                          aria-label="אפשרויות הודעה"
                          onClick={(e) => {
                            e.stopPropagation();
                            setContextState({ msg, anchor: anchorFromPointerEvent(e) });
                          }}
                          style={{
                            border: 0,
                            background: 'transparent',
                            color: 'var(--text-3)',
                            cursor: 'pointer',
                            padding: 2,
                            display: 'inline-flex',
                            marginInlineEnd: -4,
                          }}
                        >
                          <MoreVertical size={13} />
                        </button>
                      </div>

                      {msg.replyToMessage && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            jumpToMessage(msg.replyToMessage!.messageId);
                          }}
                          style={{
                            textAlign: 'right',
                            border: 0,
                            borderInlineStart: '3px solid var(--accent)',
                            borderRadius: 8,
                            padding: '4px 8px',
                            background: 'var(--surface-2)',
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 1,
                          }}
                        >
                          <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--accent)' }}>
                            {msg.replyToMessage.senderName}
                          </span>
                          <span
                            style={{
                              fontSize: 11.5,
                              color: 'var(--text-2)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              maxWidth: 220,
                            }}
                          >
                            {msg.replyToMessage.previewText}
                          </span>
                        </button>
                      )}

                      {msg.quotedTargets && msg.quotedTargets.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                          {msg.quotedTargets.map((qt, idx) => (
                            <button
                              key={`${qt.itemId}-${qt.componentId || 'top'}-${idx}`}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onJumpToQuotedTarget?.(qt);
                              }}
                              style={{
                                border: '1px solid var(--line-2)',
                                borderRadius: 10,
                                padding: '3px 8px',
                                background: 'var(--surface-2)',
                                color: 'var(--text)',
                                fontFamily: 'inherit',
                                fontSize: 11.5,
                                fontWeight: 600,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                cursor: onJumpToQuotedTarget ? 'pointer' : 'default',
                                textAlign: 'right',
                              }}
                            >
                              <CornerUpLeft size={11} color="var(--accent)" />
                              <span>
                                {qt.parentDishName ? `${qt.parentDishName} › ${qt.name}` : qt.name}
                                {typeof qt.grams === 'number' || typeof qt.calories === 'number'
                                  ? ` · ${typeof qt.grams === 'number' ? `${Math.round(qt.grams)}g` : ''}${
                                      typeof qt.grams === 'number' && typeof qt.calories === 'number'
                                        ? ' · '
                                        : ''
                                    }${typeof qt.calories === 'number' ? `${Math.round(qt.calories)} קק״ל` : ''}`
                                  : ''}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}

                      {msg.promotedOptionText && (
                        <div
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            padding: '3px 8px',
                            borderRadius: 999,
                            background: 'rgba(16, 185, 129, 0.14)',
                            color: 'var(--ok-text)',
                            fontSize: 11,
                            fontWeight: 700,
                            alignSelf: 'flex-start',
                          }}
                        >
                          <Sparkles size={11} />
                          <span>קודם כמומלץ בתפריט</span>
                        </div>
                      )}

                      {msg.photoUrls && msg.photoUrls.length > 0 && (
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns:
                              msg.photoUrls.length === 1
                                ? 'minmax(0, 220px)'
                                : 'repeat(2, minmax(0, 130px))',
                            gap: 6,
                          }}
                        >
                          {msg.photoUrls.map((url, pIdx) => (
                            <button
                              key={`${msg.id}-ph-${pIdx}`}
                              type="button"
                              aria-label={`פתח תמונה ${pIdx + 1}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenPhoto?.(url, msg.photoUrls!);
                              }}
                              style={{
                                border: 0,
                                padding: 0,
                                borderRadius: 12,
                                overflow: 'hidden',
                                aspectRatio: '4 / 3',
                                minHeight: 86,
                                background: 'var(--surface-3)',
                                cursor: 'zoom-in',
                              }}
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={url}
                                alt={`תמונה בצ׳אט ${pIdx + 1}`}
                                loading="lazy"
                                decoding="async"
                                style={{
                                  width: '100%',
                                  height: '100%',
                                  objectFit: 'cover',
                                  display: 'block',
                                }}
                              />
                            </button>
                          ))}
                        </div>
                      )}

                      {msg.text && (
                        <div
                          style={{
                            fontSize: 14,
                            lineHeight: 1.45,
                            color: 'var(--text)',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            userSelect: 'text',
                          }}
                        >
                          {msg.text}
                        </div>
                      )}

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'flex-end',
                          gap: 5,
                          fontSize: 10.5,
                          color: 'var(--text-3)',
                        }}
                      >
                        {msg.editedAt && <span>נערך</span>}
                        <span dir="ltr" className="num-mono ltr-num">
                          {formatMessageTimeIl(msg.createdAt)}
                        </span>
                        {isMine && (
                          <CheckCheck
                            size={13}
                            color={isReadByRecipient ? '#38bdf8' : 'var(--text-3)'}
                          />
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {composer && (
        <div style={{ borderTop: '1px solid var(--line)', paddingTop: 8, marginTop: 2 }}>
          {composer}
        </div>
      )}

      <WhatsAppContextMenu
        opened={Boolean(contextState)}
        anchor={contextState?.anchor}
        onClose={() => setContextState(null)}
        previewTitle={contextState?.msg.senderName}
        previewSubtitle={
          contextState ? formatChatMessagePreview(contextState.msg, 140) : undefined
        }
        items={contextMenuItems}
      />
    </section>
  );
}
