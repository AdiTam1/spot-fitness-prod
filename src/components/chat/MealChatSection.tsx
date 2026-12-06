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
import { useIsNativeOrHomeScreenApp } from '@/lib/appEnvironment';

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

const MESSAGE_GROUP_GAP_MS = 10 * 60 * 1000;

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
  const hideMenuDots = useIsNativeOrHomeScreenApp();
  const [contextState, setContextState] = useState<{
    msg: MealChatMessage;
    anchor?: WhatsAppContextMenuAnchor;
  } | null>(null);
  const contextMsg = contextState?.msg || null;
  const [pulsingMsgId, setPulsingMsgId] = useState<string | null>(null);
  const [swipeOffsets, setSwipeOffsets] = useState<Record<string, number>>({});
  const [deletingMsgId, setDeletingMsgId] = useState<string | null>(null);

  const wellRef = useRef<HTMLDivElement | null>(null);
  const lastMsgCountRef = useRef<number>(messages.length);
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
    if (highlightMessageId) return;
    const el = wellRef.current;
    if (!el) return;
    if (messages.length >= lastMsgCountRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    lastMsgCountRef.current = messages.length;
  }, [messages.length, highlightMessageId]);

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
  const activeCount = messages.filter((m) => !m.deleted).length;

  return (
    <section
      id={sectionId}
      aria-label="צ׳אט מול המאמן"
      className="spot-chat-card"
      style={{
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '9px 12px',
          borderBottom: '1px solid var(--line)',
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <MessageSquare size={15} color="var(--accent)" />
          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
            שיחה מול המאמן
          </span>
          {activeCount > 0 && (
            <span
              className="num-mono"
              style={{
                fontSize: 11,
                fontWeight: 700,
                padding: '1px 7px',
                borderRadius: 999,
                background: 'var(--fill-1)',
                color: 'var(--text-3)',
              }}
            >
              {activeCount}
            </span>
          )}
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {myUsedPhotos > 0 && (
            <span
              className="num-mono"
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: 'var(--text-3)',
              }}
            >
              תמונות: {myUsedPhotos}/{MAX_CHAT_PHOTOS_PER_USER_PER_THREAD}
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
                background: 'var(--fill-1)',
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
          className="spot-chat-well"
          style={{
            padding: '14px 12px',
            fontSize: 12.5,
            color: 'var(--text-3)',
            textAlign: 'center',
          }}
        >
          {emptyHint}
        </div>
      ) : (
        <div
          ref={wellRef}
          className="spot-chat-well"
          style={{
            maxHeight: composer ? 320 : undefined,
            overflowY: composer ? 'auto' : undefined,
          }}
        >
          {messages.map((msg, idx) => {
            const isCoachSender = msg.senderRole === 'coach' || msg.senderRole === 'admin';
            const isMine =
              msg.senderId === currentUserId ||
              (viewerIsTraineeSide ? !isCoachSender : isCoachSender);
            const offset = swipeOffsets[msg.id] || 0;
            const isPulsing = pulsingMsgId === msg.id;

            const isReadByRecipient = viewerIsTraineeSide
              ? Boolean(readState?.coachLastReadAt && readState.coachLastReadAt >= msg.createdAt)
              : Boolean(readState?.traineeLastReadAt && readState.traineeLastReadAt >= msg.createdAt);

            const prevMsg = idx > 0 ? messages[idx - 1] : null;
            const nextMsg = idx < messages.length - 1 ? messages[idx + 1] : null;

            const curTs = Date.parse(msg.createdAt) || 0;
            const prevTs = prevMsg ? Date.parse(prevMsg.createdAt) || 0 : 0;
            const nextTs = nextMsg ? Date.parse(nextMsg.createdAt) || 0 : 0;

            const prevSameSender = Boolean(
              prevMsg &&
                !prevMsg.deleted &&
                !msg.deleted &&
                prevMsg.senderId === msg.senderId &&
                Math.abs(curTs - prevTs) <= MESSAGE_GROUP_GAP_MS
            );
            const nextSameSender = Boolean(
              nextMsg &&
                !nextMsg.deleted &&
                !msg.deleted &&
                nextMsg.senderId === msg.senderId &&
                Math.abs(nextTs - curTs) <= MESSAGE_GROUP_GAP_MS
            );
            const isFirstInGroup = !prevSameSender;
            const isLastInGroup = !nextSameSender;

            const bubbleRadii: React.CSSProperties = isMine
              ? {
                  borderTopLeftRadius: 16,
                  borderBottomLeftRadius: 16,
                  borderTopRightRadius: isFirstInGroup ? 16 : 6,
                  borderBottomRightRadius: isLastInGroup ? 4 : 6,
                }
              : {
                  borderTopRightRadius: 16,
                  borderBottomRightRadius: 16,
                  borderTopLeftRadius: isFirstInGroup ? 16 : 6,
                  borderBottomLeftRadius: isLastInGroup ? 4 : 6,
                };

            const timeLabel = formatMessageTimeIl(msg.createdAt);
            const metaColor = isMine
              ? 'var(--chat-bubble-out-meta)'
              : 'var(--chat-bubble-in-meta)';

            const metaNode = (
              <span className="spot-chat-meta-inline" style={{ color: metaColor }}>
                {msg.editedAt && <span>נערך</span>}
                <span dir="ltr" className="num-mono ltr-num">
                  {timeLabel}
                </span>
                {isMine && (
                  <CheckCheck
                    size={12}
                    color={isReadByRecipient ? '#38bdf8' : 'currentColor'}
                  />
                )}
              </span>
            );

            return (
              <div
                key={msg.id}
                id={`spot-chat-msg-${msg.id}`}
                style={{
                  position: 'relative',
                  display: 'flex',
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: isMine ? 'flex-start' : 'flex-end',
                  gap: 4,
                  marginTop: idx === 0 ? 0 : isFirstInGroup ? 9 : 3,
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
                    <CornerUpLeft size={15} />
                  </div>
                )}

                {!hideMenuDots && !msg.deleted && !isMine && (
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
                      opacity: 0.65,
                      cursor: 'pointer',
                      width: 24,
                      height: 24,
                      padding: 0,
                      borderRadius: 999,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <MoreVertical size={13} />
                  </button>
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
                  className={`spot-chat-bubble ${
                    isMine && !msg.deleted ? 'spot-chat-bubble-out' : 'spot-chat-bubble-in'
                  }`}
                  style={{
                    ...bubbleRadii,
                    borderColor: isPulsing ? 'var(--accent)' : undefined,
                    boxShadow: isPulsing ? '0 0 0 1px var(--accent)' : undefined,
                    transform: offset !== 0 ? `translateX(${offset}px)` : undefined,
                    transition:
                      offset !== 0
                        ? 'none'
                        : 'transform 160ms ease, border-color 220ms ease',
                  }}
                >
                  {msg.deleted ? (
                    <span
                      style={{
                        fontSize: 12,
                        fontStyle: 'italic',
                        color: 'var(--text-3)',
                      }}
                    >
                      {DELETED_CHAT_MESSAGE_PLACEHOLDER}
                    </span>
                  ) : (
                    <>
                      {!isMine && isFirstInGroup && msg.senderName && (
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 700,
                            lineHeight: 1.15,
                            color: isCoachSender
                              ? 'var(--accent-orange-bright)'
                              : 'var(--text-2)',
                          }}
                        >
                          {msg.senderName}
                        </span>
                      )}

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
                            borderInlineStart: '2.5px solid var(--accent)',
                            borderRadius: 8,
                            padding: '3px 7px',
                            background: isMine ? 'rgba(255, 255, 255, 0.1)' : 'var(--fill-1)',
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 1,
                          }}
                        >
                          <span
                            style={{
                              fontSize: 10.5,
                              fontWeight: 700,
                              color: isMine ? '#eb931c' : 'var(--accent-orange-bright)',
                            }}
                          >
                            {msg.replyToMessage.senderName}
                          </span>
                          <span
                            style={{
                              fontSize: 11,
                              color: isMine ? 'rgba(255, 255, 255, 0.78)' : 'var(--text-2)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              maxWidth: 210,
                            }}
                          >
                            {msg.replyToMessage.previewText}
                          </span>
                        </button>
                      )}

                      {msg.quotedTargets && msg.quotedTargets.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                          {msg.quotedTargets.map((qt, qIdx) => (
                            <button
                              key={`${qt.itemId}-${qt.componentId || 'top'}-${qIdx}`}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onJumpToQuotedTarget?.(qt);
                              }}
                              style={{
                                border: isMine
                                  ? '1px solid rgba(255, 255, 255, 0.14)'
                                  : '1px solid var(--line)',
                                borderRadius: 8,
                                padding: '2px 7px',
                                background: isMine
                                  ? 'rgba(255, 255, 255, 0.1)'
                                  : 'var(--fill-1)',
                                color: 'inherit',
                                fontFamily: 'inherit',
                                fontSize: 11,
                                fontWeight: 600,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                cursor: onJumpToQuotedTarget ? 'pointer' : 'default',
                                textAlign: 'right',
                              }}
                            >
                              <CornerUpLeft
                                size={10}
                                color={isMine ? '#eb931c' : 'var(--accent)'}
                              />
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
                            gap: 4,
                            padding: '2px 7px',
                            borderRadius: 999,
                            background: 'rgba(16, 185, 129, 0.16)',
                            color: isMine ? '#4ade80' : 'var(--ok-text)',
                            fontSize: 10.5,
                            fontWeight: 700,
                            alignSelf: 'flex-start',
                          }}
                        >
                          <Sparkles size={10} />
                          <span>קודם כמומלץ בתפריט</span>
                        </div>
                      )}

                      {msg.photoUrls && msg.photoUrls.length > 0 && (
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns:
                              msg.photoUrls.length === 1
                                ? 'minmax(0, 210px)'
                                : 'repeat(2, minmax(0, 124px))',
                            gap: 4,
                            marginTop: 1,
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
                                borderRadius: 10,
                                overflow: 'hidden',
                                aspectRatio: '4 / 3',
                                minHeight: 74,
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

                      {msg.text ? (
                        <div className="spot-chat-bubble-body">
                          {msg.text}
                          {metaNode}
                        </div>
                      ) : (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'flex-end',
                            gap: 3,
                            fontSize: 10,
                            lineHeight: 1,
                            color: metaColor,
                            marginTop: 2,
                          }}
                        >
                          {msg.editedAt && <span>נערך</span>}
                          <span dir="ltr" className="num-mono ltr-num">
                            {timeLabel}
                          </span>
                          {isMine && (
                            <CheckCheck
                              size={12}
                              color={isReadByRecipient ? '#38bdf8' : 'currentColor'}
                            />
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {!hideMenuDots && !msg.deleted && isMine && (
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
                      opacity: 0.65,
                      cursor: 'pointer',
                      width: 24,
                      height: 24,
                      padding: 0,
                      borderRadius: 999,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <MoreVertical size={13} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {composer && (
        <div
          style={{
            borderTop: '1px solid var(--line)',
            padding: '8px 10px 10px',
            background: 'var(--chat-card-bg)',
          }}
        >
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
