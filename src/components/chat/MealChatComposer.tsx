'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  CornerUpLeft,
  Edit3,
  Loader2,
  Mic,
  MicOff,
  RefreshCw,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import {
  MealChatMessage,
  MealChatQuotedTarget,
  MealTemplateSlot,
} from '@/types/nutrition';
import {
  countActiveChatPhotosBySender,
  formatChatMessagePreview,
  MAX_CHAT_MESSAGE_LENGTH,
  MAX_CHAT_PHOTOS_PER_USER_PER_THREAD,
} from '@/lib/mealChat';
import { compressChatImageToBlob } from '@/utils/imageCompression';
import { uploadChatImageBlobToStorage } from '@/lib/mediaUploadClient';
import {
  startUnifiedVoiceCapture,
  VoiceCaptureController,
  VoiceCaptureState,
} from '@/lib/voiceRecorder';

interface StagedChatPhoto {
  id: string;
  previewUrl: string;
  status: 'uploading' | 'uploaded' | 'error';
  remoteUrl?: string;
  blob?: Blob;
  errorText?: string;
}

export interface MealChatComposerProps {
  traineeId: string;
  senderId: string;
  existingChat: MealChatMessage[];
  replyToMessage?: MealChatMessage | null;
  onClearReplyMessage?: () => void;
  quotedTargets?: MealChatQuotedTarget[];
  onRemoveQuotedTarget?: (index: number) => void;
  onClearQuotedTargets?: () => void;
  editingMessage?: MealChatMessage | null;
  onCancelEdit?: () => void;
  onSubmitSend: (payload: {
    text: string;
    photoUrls: string[];
    quotedTargets?: MealChatQuotedTarget[];
    replyToMessageId?: string;
    clientMessageId: string;
    promoteToSlotId?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onSubmitEdit?: (payload: {
    messageId: string;
    text: string;
    photoUrls?: string[];
  }) => Promise<{ ok: boolean; error?: string }>;
  isCoach?: boolean;
  promoteSlotOptions?: MealTemplateSlot[];
  placeholder?: string;
  focusInputNonce?: number;
  onInputFocusScroll?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  leftAccessory?: React.ReactNode;
  disabled?: boolean;
}

function makeClientMsgId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cmsg-${crypto.randomUUID()}`;
  }
  return `cmsg-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function MealChatComposer({
  traineeId,
  senderId,
  existingChat,
  replyToMessage,
  onClearReplyMessage,
  quotedTargets = [],
  onRemoveQuotedTarget,
  onClearQuotedTargets,
  editingMessage,
  onCancelEdit,
  onSubmitSend,
  onSubmitEdit,
  isCoach = false,
  promoteSlotOptions = [],
  placeholder = 'כתוב הודעה או שאלה…',
  focusInputNonce = 0,
  onInputFocusScroll,
  onDirtyChange,
  leftAccessory,
  disabled = false,
}: MealChatComposerProps) {
  const [text, setText] = useState('');
  const [stagedPhotos, setStagedPhotos] = useState<StagedChatPhoto[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [promoteToSlotId, setPromoteToSlotId] = useState<string>('');
  const [voiceState, setVoiceState] = useState<VoiceCaptureState>('idle');

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const voiceCtrlRef = useRef<VoiceCaptureController | null>(null);
  const voiceBaseTextRef = useRef<string>('');
  const clientMessageIdRef = useRef<string>(makeClientMsgId());
  const previewUrlsRef = useRef<Set<string>>(new Set());

  const activeExistingPhotos = useMemo(
    () => countActiveChatPhotosBySender(existingChat, senderId),
    [existingChat, senderId]
  );

  const usedPhotoCount = editingMessage
    ? activeExistingPhotos
    : activeExistingPhotos + stagedPhotos.length;

  const remainingPhotos = editingMessage
    ? 0
    : Math.max(0, MAX_CHAT_PHOTOS_PER_USER_PER_THREAD - usedPhotoCount);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(96, Math.max(34, ta.scrollHeight))}px`;
  }, [text]);

  useEffect(() => {
    if (editingMessage) {
      setText(editingMessage.text || '');
      setErrorMsg(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [editingMessage]);

  useEffect(() => {
    if (focusInputNonce > 0) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    }
  }, [focusInputNonce]);

  useEffect(() => {
    const dirty =
      Boolean(text.trim()) ||
      stagedPhotos.length > 0 ||
      Boolean(replyToMessage) ||
      quotedTargets.length > 0 ||
      Boolean(editingMessage);
    onDirtyChange?.(dirty);
  }, [text, stagedPhotos.length, replyToMessage, quotedTargets.length, editingMessage, onDirtyChange]);

  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      voiceCtrlRef.current?.cancel();
      voiceCtrlRef.current = null;
      for (const u of urls) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
      urls.clear();
    };
  }, []);

  const uploadOneBlob = async (stagedId: string, blob: Blob) => {
    const uploadRes = await uploadChatImageBlobToStorage(blob, { traineeId });
    if (uploadRes.ok && uploadRes.mediaUrl) {
      setStagedPhotos((prev) =>
        prev.map((p) =>
          p.id === stagedId
            ? {
                ...p,
                status: 'uploaded',
                remoteUrl: uploadRes.mediaUrl,
                blob: undefined,
                errorText: undefined,
              }
            : p
        )
      );
      return;
    }
    setStagedPhotos((prev) =>
      prev.map((p) =>
        p.id === stagedId
          ? {
              ...p,
              status: 'error',
              blob,
              errorText:
                (!uploadRes.ok ? uploadRes.error : undefined) ||
                'העלאה נכשלה — לחץ לניסיון חוזר',
            }
          : p
      )
    );
  };

  const handlePickPhotos = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = Array.from(e.target.files || []);
    e.target.value = '';
    if (fileList.length === 0 || editingMessage) return;

    const avail = Math.max(
      0,
      MAX_CHAT_PHOTOS_PER_USER_PER_THREAD - (activeExistingPhotos + stagedPhotos.length)
    );
    if (avail <= 0) {
      setErrorMsg(
        `הגעת למכסה של ${MAX_CHAT_PHOTOS_PER_USER_PER_THREAD} תמונות פעילות בשיחה זו. מחיקת הודעה עם תמונה מפנה מקום.`
      );
      return;
    }

    const picked = fileList.slice(0, avail);
    if (picked.length < fileList.length) {
      setErrorMsg(
        `ניתן לצרף עוד ${avail} תמונות בלבד בשיחה זו (מכסה של ${MAX_CHAT_PHOTOS_PER_USER_PER_THREAD} למשתמש).`
      );
    } else {
      setErrorMsg(null);
    }

    for (const file of picked) {
      const stagedId = `chatph-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      try {
        const compressed = await compressChatImageToBlob(file);
        const previewUrl = URL.createObjectURL(compressed.blob);
        previewUrlsRef.current.add(previewUrl);
        setStagedPhotos((prev) => [
          ...prev,
          { id: stagedId, previewUrl, status: 'uploading' },
        ]);
        void uploadOneBlob(stagedId, compressed.blob);
      } catch (err) {
        const msg =
          err instanceof Error && err.message
            ? err.message
            : 'לא ניתן לפענח תמונה זו (ייתכן פורמט HEIC שאינו נתמך בדפדפן זה).';
        setErrorMsg(msg);
      }
    }
  };

  const removeStagedPhoto = (id: string) => {
    setStagedPhotos((prev) => {
      const target = prev.find((p) => p.id === id);
      if (target) {
        previewUrlsRef.current.delete(target.previewUrl);
        try {
          URL.revokeObjectURL(target.previewUrl);
        } catch {
          // ignore
        }
      }
      return prev.filter((p) => p.id !== id);
    });
  };

  const retryStagedPhoto = (photo: StagedChatPhoto) => {
    if (!photo.blob) return;
    setErrorMsg(null);
    setStagedPhotos((prev) =>
      prev.map((p) =>
        p.id === photo.id ? { ...p, status: 'uploading', errorText: undefined } : p
      )
    );
    void uploadOneBlob(photo.id, photo.blob);
  };

  const toggleVoice = () => {
    if (voiceState === 'listening') {
      voiceCtrlRef.current?.stop();
      voiceCtrlRef.current = null;
      return;
    }
    if (voiceState === 'transcribing') {
      voiceCtrlRef.current?.cancel();
      voiceCtrlRef.current = null;
      setVoiceState('idle');
      return;
    }
    setErrorMsg(null);
    voiceBaseTextRef.current = text.trim();
    voiceCtrlRef.current = startUnifiedVoiceCapture({
      onStateChange: (next) => setVoiceState(next),
      onTranscript: (transcript) => {
        const clean = transcript.trim();
        if (!clean) return;
        const base = voiceBaseTextRef.current;
        setText(
          (base ? `${base} ${clean}` : clean).slice(0, MAX_CHAT_MESSAGE_LENGTH)
        );
      },
      onError: (msg) => {
        setErrorMsg(msg);
        setVoiceState('idle');
      },
    });
  };

  const handleSubmit = async () => {
    if (submitting || disabled) return;
    const trimmed = text.trim();

    if (editingMessage && onSubmitEdit) {
      if (!trimmed && (!editingMessage.photoUrls || editingMessage.photoUrls.length === 0)) {
        setErrorMsg('ההודעה אינה יכולה להישאר ריקה');
        return;
      }
      setSubmitting(true);
      setErrorMsg(null);
      try {
        const res = await onSubmitEdit({
          messageId: editingMessage.id,
          text: trimmed,
        });
        if (!res.ok) {
          setErrorMsg(res.error || 'עדכון ההודעה נכשל');
          return;
        }
        setText('');
        onCancelEdit?.();
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (stagedPhotos.some((p) => p.status === 'uploading')) {
      setErrorMsg('ממתין לסיום העלאת התמונות…');
      return;
    }
    if (stagedPhotos.some((p) => p.status === 'error')) {
      setErrorMsg('חלק מהתמונות לא הועלו — לחץ על "נסה שוב" או הסר אותן לפני השליחה.');
      return;
    }

    const uploadedUrls = stagedPhotos
      .map((p) => p.remoteUrl)
      .filter((u): u is string => Boolean(u));

    if (!trimmed && uploadedUrls.length === 0) {
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onSubmitSend({
        text: trimmed,
        photoUrls: uploadedUrls,
        ...(quotedTargets.length > 0 ? { quotedTargets } : {}),
        ...(replyToMessage ? { replyToMessageId: replyToMessage.id } : {}),
        clientMessageId: clientMessageIdRef.current,
        ...(isCoach && promoteToSlotId ? { promoteToSlotId } : {}),
      });
      if (!res.ok) {
        setErrorMsg(res.error || 'שליחת ההודעה נכשלה — נסה שוב');
        return;
      }
      clientMessageIdRef.current = makeClientMsgId();
      setText('');
      setPromoteToSlotId('');
      for (const p of stagedPhotos) {
        previewUrlsRef.current.delete(p.previewUrl);
        try {
          URL.revokeObjectURL(p.previewUrl);
        } catch {
          // ignore
        }
      }
      setStagedPhotos([]);
      onClearReplyMessage?.();
      onClearQuotedTargets?.();
    } finally {
      setSubmitting(false);
    }
  };

  const hasUploadingPhoto = stagedPhotos.some((p) => p.status === 'uploading');
  const hasErrorPhoto = stagedPhotos.some((p) => p.status === 'error');
  const canSubmit = editingMessage
    ? Boolean(
        text.trim() || (editingMessage.photoUrls && editingMessage.photoUrls.length > 0)
      ) && !submitting
    : (Boolean(text.trim()) || stagedPhotos.length > 0) &&
      !hasUploadingPhoto &&
      !hasErrorPhoto &&
      !submitting &&
      !disabled;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        width: '100%',
      }}
    >
      {errorMsg && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '6px 10px',
            borderRadius: 12,
            background: 'rgba(239, 68, 68, 0.14)',
            border: '1px solid rgba(239, 68, 68, 0.38)',
            color: 'var(--danger-text)',
            fontSize: 12,
            fontWeight: 700,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span>{errorMsg}</span>
          </span>
          <button
            type="button"
            aria-label="סגור שגיאה"
            onClick={() => setErrorMsg(null)}
            style={{
              border: 0,
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              padding: 2,
              display: 'inline-flex',
            }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Editing banner / Reply preview / Multi-item quoted targets */}
      {editingMessage && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '6px 10px',
            borderRadius: 12,
            background: 'var(--chat-input-bg)',
            borderInlineStart: '2.5px solid var(--accent)',
            fontSize: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Edit3 size={13} color="var(--accent-orange-bright)" style={{ flexShrink: 0 }} />
            <span style={{ fontWeight: 700, color: 'var(--accent-orange-bright)' }}>
              עורך הודעה:
            </span>
            <span
              style={{
                color: 'var(--text-2)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {editingMessage.text || 'תמונה'}
            </span>
          </div>
          <button
            type="button"
            aria-label="בטל עריכה"
            onClick={() => {
              setText('');
              onCancelEdit?.();
            }}
            style={{
              border: 0,
              background: 'transparent',
              color: 'var(--text-2)',
              cursor: 'pointer',
              padding: 2,
              display: 'inline-flex',
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {!editingMessage && replyToMessage && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '6px 10px',
            borderRadius: 12,
            background: 'var(--chat-input-bg)',
            borderInlineStart: '2.5px solid var(--accent)',
            fontSize: 12,
          }}
        >
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                fontWeight: 700,
                color: 'var(--accent-orange-bright)',
              }}
            >
              <CornerUpLeft size={12} />
              <span>הגבה אל {replyToMessage.senderName}</span>
            </div>
            <div
              style={{
                color: 'var(--text-2)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {formatChatMessagePreview(replyToMessage, 90)}
            </div>
          </div>
          <button
            type="button"
            aria-label="הסר ציטוט הודעה"
            onClick={() => onClearReplyMessage?.()}
            style={{
              border: 0,
              background: 'transparent',
              color: 'var(--text-2)',
              cursor: 'pointer',
              padding: 2,
              display: 'inline-flex',
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {!editingMessage && quotedTargets.length > 0 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            padding: '6px 8px',
            borderRadius: 12,
            background: 'var(--chat-input-bg)',
            border: '1px solid var(--line)',
          }}
        >
          <span
            style={{
              fontSize: 11.5,
              fontWeight: 700,
              color: 'var(--accent-orange-bright)',
              marginInlineEnd: 2,
            }}
          >
            מצוטטים ({quotedTargets.length}):
          </span>
          {quotedTargets.map((q, idx) => (
            <span
              key={`${q.itemId}-${q.componentId || 'top'}-${idx}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '3px 8px',
                borderRadius: 999,
                background: 'var(--card)',
                border: '1px solid var(--line-2)',
                fontSize: 11.5,
                fontWeight: 600,
                maxWidth: '100%',
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {q.parentDishName ? `${q.parentDishName} › ${q.name}` : q.name}
                {typeof q.grams === 'number' ? ` (${Math.round(q.grams)}g)` : ''}
              </span>
              {onRemoveQuotedTarget && (
                <button
                  type="button"
                  aria-label={`הסר ${q.name} מהציטוט`}
                  onClick={() => onRemoveQuotedTarget(idx)}
                  style={{
                    border: 0,
                    background: 'transparent',
                    color: 'var(--text-3)',
                    cursor: 'pointer',
                    padding: 0,
                    display: 'inline-flex',
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      {/* Staged photo thumbnails */}
      {!editingMessage && stagedPhotos.length > 0 && (
        <div data-h-scroll style={{ display: 'flex', gap: 8, paddingBottom: 2 }}>
          {stagedPhotos.map((p) => (
            <div
              key={p.id}
              style={{
                position: 'relative',
                width: 66,
                height: 66,
                borderRadius: 14,
                overflow: 'hidden',
                flex: 'none',
                border:
                  p.status === 'error'
                    ? '1.5px solid var(--danger-text)'
                    : '1px solid var(--line-2)',
                background: 'var(--surface-2)',
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={p.previewUrl}
                alt="תצוגה מקדימה"
                style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
              />
              {p.status === 'uploading' && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: 'rgba(0,0,0,0.52)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#fff',
                  }}
                >
                  <Loader2 size={18} className="spot-spinner" />
                </div>
              )}
              {p.status === 'error' && (
                <button
                  type="button"
                  onClick={() => retryStagedPhoto(p)}
                  title={p.errorText || 'נסה להעלות שוב'}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: 'rgba(127, 29, 29, 0.78)',
                    border: 0,
                    color: '#fff',
                    fontSize: 10,
                    fontWeight: 700,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 2,
                    cursor: 'pointer',
                  }}
                >
                  <RefreshCw size={13} />
                  <span>נסה שוב</span>
                </button>
              )}
              <button
                type="button"
                aria-label="הסר תמונה"
                onClick={() => removeStagedPhoto(p.id)}
                style={{
                  position: 'absolute',
                  top: 3,
                  right: 3,
                  width: 20,
                  height: 20,
                  borderRadius: 999,
                  border: 0,
                  background: 'rgba(0,0,0,0.72)',
                  color: '#fff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                }}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Coach optional promote-to-recommended selector on Saved Meal chat */}
      {isCoach && !editingMessage && promoteSlotOptions.length > 0 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            fontSize: 12,
          }}
        >
          <Sparkles size={13} color="var(--accent-volt)" />
          <label htmlFor="spot-promote-slot-sel" style={{ fontWeight: 700, color: 'var(--text-2)' }}>
            קדם כמומלצת בתפריט:
          </label>
          <select
            id="spot-promote-slot-sel"
            value={promoteToSlotId}
            onChange={(e) => setPromoteToSlotId(e.target.value)}
            style={{
              height: 30,
              borderRadius: 999,
              border: '1px solid var(--line-2)',
              background: 'var(--surface-2)',
              color: 'var(--text)',
              padding: '0 10px',
              fontSize: 12,
              fontFamily: 'inherit',
            }}
          >
            <option value="">ללא קידום (תשובה בלבד)</option>
            {promoteSlotOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Main rounded WhatsApp-like composer bar */}
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}>
        {leftAccessory}

        <div
          className="spot-chat-composer-pill"
          style={{
            flex: 1,
            minWidth: 0,
          }}
        >
          {!editingMessage && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(e) => void handlePickPhotos(e)}
              />
              <button
                type="button"
                aria-label={`צרף תמונה לצ׳אט (${usedPhotoCount}/${MAX_CHAT_PHOTOS_PER_USER_PER_THREAD})`}
                title={`תמונות בצ׳אט (${usedPhotoCount}/${MAX_CHAT_PHOTOS_PER_USER_PER_THREAD})`}
                disabled={disabled || submitting}
                onClick={() => {
                  if (remainingPhotos <= 0) {
                    setErrorMsg(
                      `הגעת למכסה של ${MAX_CHAT_PHOTOS_PER_USER_PER_THREAD} תמונות פעילות בשיחה זו. מחיקת הודעה עם תמונה מפנה מקום.`
                    );
                    return;
                  }
                  fileInputRef.current?.click();
                }}
                style={{
                  position: 'relative',
                  width: 34,
                  height: 34,
                  borderRadius: 999,
                  border: 0,
                  background: 'transparent',
                  color: remainingPhotos > 0 ? 'var(--text-2)' : 'var(--text-3)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  flexShrink: 0,
                }}
              >
                <Camera size={17} />
                {usedPhotoCount > 0 && (
                  <span
                    className="num-mono"
                    style={{
                      position: 'absolute',
                      top: -2,
                      right: -3,
                      fontSize: 9.5,
                      fontWeight: 800,
                      padding: '0 4px',
                      borderRadius: 999,
                      background:
                        remainingPhotos === 0 ? 'var(--danger-text)' : 'var(--accent)',
                      color: '#fff',
                      lineHeight: 1.35,
                    }}
                  >
                    {usedPhotoCount}/{MAX_CHAT_PHOTOS_PER_USER_PER_THREAD}
                  </span>
                )}
              </button>
            </>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            disabled={disabled || submitting}
            maxLength={MAX_CHAT_MESSAGE_LENGTH}
            placeholder={placeholder}
            aria-label={placeholder}
            onFocus={() => {
              onInputFocusScroll?.();
            }}
            onChange={(e) => setText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                const isCoarsePointer =
                  typeof window !== 'undefined' &&
                  window.matchMedia?.('(pointer: coarse)')?.matches;
                if (!isCoarsePointer) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              maxHeight: 96,
              minHeight: 34,
              padding: '6px 4px',
              border: 0,
              outline: 'none',
              resize: 'none',
              background: 'transparent',
              color: 'var(--text)',
              fontFamily: 'inherit',
              fontSize: 16,
              lineHeight: 1.32,
              overflowY: 'auto',
            }}
          />

          <button
            type="button"
            aria-label={
              voiceState === 'listening'
                ? 'עצור הקלטה'
                : voiceState === 'transcribing'
                ? 'מתמלל…'
                : 'הכתבה קולית'
            }
            disabled={disabled || submitting || voiceState === 'transcribing'}
            onClick={toggleVoice}
            style={{
              width: 34,
              height: 34,
              borderRadius: 999,
              border: 0,
              background:
                voiceState === 'listening'
                  ? 'rgba(239, 68, 68, 0.16)'
                  : 'transparent',
              color:
                voiceState === 'listening'
                  ? 'var(--danger-text)'
                  : 'var(--text-2)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            {voiceState === 'listening' ? (
              <MicOff size={16} />
            ) : voiceState === 'transcribing' ? (
              <Loader2 size={16} className="spot-spinner" />
            ) : (
              <Mic size={16} />
            )}
          </button>

          <button
            type="button"
            aria-label={editingMessage ? 'שמור עריכת הודעה' : 'שלח הודעה בצ׳אט'}
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            style={{
              width: 34,
              height: 34,
              borderRadius: 999,
              border: 0,
              padding: 0,
              background: canSubmit ? 'var(--accent)' : 'var(--fill-1)',
              color: canSubmit ? 'var(--on-accent)' : 'var(--text-3)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              cursor: canSubmit ? 'pointer' : 'not-allowed',
              transition: 'background-color 140ms ease, color 140ms ease, transform 140ms ease',
            }}
          >
            {submitting ? (
              <Loader2 size={15} className="spot-spinner" />
            ) : editingMessage ? (
              <Check size={16} strokeWidth={2.5} />
            ) : (
              <Send size={15} style={{ transform: 'rotate(180deg)' }} />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
