'use client';

import { ResilientImage } from './ui/ResilientImage';
import React, { useState } from 'react';
import { ImageLightbox } from './ui/ImageLightbox';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Clock,
  History,
  Image as ImageIcon,
  RotateCcw,
  Sparkles,
  User,
} from 'lucide-react';
import type {
  AiFailedDraftSnapshot,
  LoggedMealEntry,
  MealHistoryEntry,
  PhotoAngleKind,
} from '@/types/nutrition';
import { doesMealMatchHistorySnapshot, pickHistoryPhotoUrl, resolveMealPhotos } from '@/lib/mealHistory';
import { historyDayTitle, historyTime, israelDayKey } from '@/lib/historyTime';
import { isMealStateSnapshot } from '@/lib/mealHistoryMerge';
import { sanitizeAiScanExplanation } from '@/lib/aiExplanation';

interface MealHistoryPanelProps {
  meal?: LoggedMealEntry;
  /** YYYY-MM-DD of the diary day the meal belongs to */
  mealDate?: string;
  /** 'loading' / 'error': only the short (lite) list is here, without versions, texts and photos */
  loadState?: 'ready' | 'loading' | 'error';
  onRetryLoad?: () => void;
  /** the open meal has edits that were not saved: going back to a version would drop them, so it asks first */
  hasUnsavedChanges?: boolean;
  highlightedEventId?: string | null;
  onRetryFailed?: (draft?: AiFailedDraftSnapshot, event?: MealHistoryEntry) => void;
  onRestoreCoachDeletedItem?: (params: {
    noticeId?: string;
    historyEventId?: string;
    itemId?: string;
  }) => Promise<{ error?: string } | void>;
  onRollbackToEntry?: (historyEntryId: string) => Promise<{ error?: string } | void>;
}

const KIND_LABELS: Record<MealHistoryEntry['kind'], string> = {
  ai_analyze: 'שליחה ל-AI',
  ai_adjust: 'תיקון AI',
  ai_clarify: 'הבהרת תווית AI',
  ai_failed: 'שגיאה בשליחת AI',
  manual_add: 'הוספה ידנית / מאגר',
  manual_edit: 'עריכה ידנית',
  manual_remove: 'הסרה ידנית',
  coach_edit: 'עריכת מאמן',
  coach_ai: 'עדכון AI ע"י מאמן',
  coach_feedback: 'משוב מאמן',
  restore_deleted: 'שחזור פריט',
  rollback_snapshot: 'חזרה למצב קודם (Rollback)',
  conflict_override: 'התנגשות עריכות — נבחרה הגרסה החדשה',
  conflict_discard: 'התנגשות עריכות — גרסה שנדחתה (שמורה)',
  details_edit: 'תמונות ותיאור',
  baseline: 'מצב קודם',
};

const ANGLE_BADGE: Record<PhotoAngleKind, string> = {
  unset: 'זווית רגילה',
  label: 'טבלת ערכים',
  'top-down': '90° מלמעלה',
  'side-45': '~45° מהצד',
  other: 'זווית נוספת',
};

function cleanDisplayText(raw: string): string {
  return String(raw || '')
    .replace(/&#x27;|&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&');
}

interface VersionPhoto {
  url: string;
  removed: boolean;
}

/** Photos of a version; the ones the previous version had and this one does not are marked as removed. undefined = not recorded. */
export function versionPhotos(
  meal: LoggedMealEntry | undefined,
  ev: MealHistoryEntry,
  older: MealHistoryEntry | undefined,
  isNewestVersion: boolean
): VersionPhoto[] | undefined {
  const store = meal?.photoStore || {};
  // an event of this device that did not reach the server yet: the newest version is the meal itself
  const keys = ev.photosSnapshot;
  if (!keys) return isNewestVersion ? resolveMealPhotos(meal).map((url) => ({ url, removed: false })) : undefined;
  const gone = (older?.photosSnapshot || []).filter((k) => !keys.includes(k));
  return [...keys.map((k) => ({ k, removed: false })), ...gone.map((k) => ({ k, removed: true }))]
    .map(({ k, removed }) => ({ url: store[k] || '', removed }))
    .filter((x) => x.url);
}

/** "What the meal was": everything the version holds, read from the already loaded history. */
function MealVersionDetails({
  meal,
  ev,
  older,
  isNewestVersion,
  onOpenPhotos,
}: {
  meal?: LoggedMealEntry;
  ev: MealHistoryEntry;
  older?: MealHistoryEntry;
  isNewestVersion: boolean;
  onOpenPhotos: (images: { url: string; caption: string }[], index: number) => void;
}) {
  const items = ev.itemsSnapshot || [];
  const photos = versionPhotos(meal, ev, older, isNewestVersion);
  const note = ev.photoNoteSnapshot ?? (isNewestVersion ? meal?.photoNote : undefined);
  const caption = (p: VersionPhoto) => (p.removed ? 'הוסרה בגרסה זו' : 'תמונה בגרסה זו');
  return (
    <div
      data-testid="history-version-details"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        fontSize: 12.5,
        lineHeight: 1.45,
        padding: '10px 11px',
        borderRadius: 14,
        background: 'var(--fill-1)',
        border: '1px solid var(--line)',
      }}
    >
      {ev.mealTimeSnapshot ? (
        <div style={{ color: 'var(--text-2)' }}>
          <strong style={{ color: 'var(--text)' }}>שעת הארוחה:</strong> <bdi className="num-mono">{ev.mealTimeSnapshot}</bdi>
        </div>
      ) : null}
      {items.length === 0 ? (
        <div style={{ color: 'var(--text-2)' }}>לא היו פריטים בארוחה</div>
      ) : (
        <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 5 }}>
          {items.map((it, i) => (
            <li key={`${it.id}-${i}`}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontWeight: 700, color: 'var(--text)', minWidth: 0 }}>{cleanDisplayText(it.name)}</span>
                <span className="num-mono" style={{ color: 'var(--text-2)', flexShrink: 0 }}>
                  {Math.round(it.grams || 0)} גרם · {Math.round(it.macros?.calories || 0)} קק״ל
                </span>
              </div>
              {(it.components || []).length > 0 && (
                <div style={{ color: 'var(--text-3)' }}>
                  {it.components!.map((c) => `${cleanDisplayText(c.name)} ${Math.round(c.grams || 0)} גרם`).join(', ')}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {note ? (
        <div style={{ color: 'var(--text-2)' }}>
          <strong style={{ color: 'var(--text)' }}>תיאור:</strong> {cleanDisplayText(note)}
        </div>
      ) : null}
      {photos === undefined ? (
        <div style={{ color: 'var(--text-3)' }}>התמונות והתיאור לא תועדו בגרסה זו</div>
      ) : (
        photos.length > 0 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {photos.map((p, i) => (
              <button
                key={`${p.url}-${i}`}
                type="button"
                aria-label={caption(p)}
                onClick={() => onOpenPhotos(photos.map((x) => ({ url: x.url, caption: caption(x) })), i)}
                style={{
                  border: 'none',
                  padding: 0,
                  background: 'transparent',
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 3,
                  fontFamily: 'inherit',
                }}
              >
                <ResilientImage
                  src={p.url}
                  alt={caption(p)}
                  style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 10, opacity: p.removed ? 0.5 : 1 }}
                />
                {p.removed && <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--danger-text)' }}>הוסרה</span>}
              </button>
            ))}
          </div>
        )
      )}
    </div>
  );
}

export function MealHistoryPanel({
  meal,
  mealDate,
  loadState = 'ready',
  onRetryLoad,
  hasUnsavedChanges = false,
  highlightedEventId,
  onRetryFailed,
  onRestoreCoachDeletedItem,
  onRollbackToEntry,
}: MealHistoryPanelProps) {
  const history = meal?.history || [];
  const photoStore = meal?.photoStore || {};
  // history is newest first
  const latestPhotoEventId = history.find((h) => (h.aiDetail?.photos?.length || 0) > 0)?.id;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openVersionId, setOpenVersionId] = useState<string | null>(null);
  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(null);
  const versions = history.filter(isMealStateSnapshot);
  const idsInMeal = new Set((meal?.items || []).flatMap((it) => [it.id, ...(it.components || []).map((c) => c.id)]));
  const dayKeys = history.map((ev) => israelDayKey(ev.timestamp));
  // one day that is the meal's own day needs no title
  const showDays = new Set(dayKeys).size > 1 || (Boolean(mealDate) && dayKeys[0] !== mealDate);
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const [lightboxState, setLightboxState] = useState<{
    images: { url: string; caption: string }[];
    index: number;
  } | null>(null);

  if (history.length === 0) {
    return (
      <div
        style={{
          padding: 28,
          textAlign: 'center',
          color: 'var(--text-2)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <History size={28} strokeWidth={1.6} />
        <span style={{ fontSize: 14, fontWeight: 700 }}>
          עוד אין היסטוריית שינויים לארוחה זו
        </span>
        <span style={{ fontSize: 12.5 }}>
          כל שליחה ל-AI, עריכה, הוספה, הסרה או שינוי מצד המאמן יופיעו כאן.
        </span>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 4, paddingBottom: 12 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingInline: 2,
        }}
      >
        <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text-2)' }}>
          ציר זמן עריכות ושליחות ({history.length})
        </span>
      </div>
      {loadState !== 'ready' && (
        <div
          role="status"
          data-testid="history-load-state"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            fontSize: 12.5,
            fontWeight: 600,
            color: 'var(--text-2)',
            background: 'var(--fill-1)',
            border: '1px solid var(--line)',
            borderRadius: 14,
            padding: '9px 12px',
          }}
        >
          <span>
            {loadState === 'loading'
              ? 'טוען היסטוריה מלאה...'
              : offline
              ? 'אין חיבור. מוצגת היסטוריה חלקית.'
              : 'לא הצלחנו לטעון את ההיסטוריה המלאה. חלק מהפרטים חסרים.'}
          </span>
          {loadState === 'error' && onRetryLoad && (
            <button
              type="button"
              onClick={onRetryLoad}
              className="btn-surface"
              style={{ height: 32, padding: '0 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer', flexShrink: 0 }}
            >
              נסה שוב
            </button>
          )}
        </div>
      )}
      {history.map((ev, evIdx) => {
        const versionIdx = versions.indexOf(ev);
        const olderVersion = versionIdx >= 0 ? versions[versionIdx + 1] : undefined;
        const hasVersion = Array.isArray(ev.itemsSnapshot);
        const canRollback = hasVersion && ev.kind !== 'ai_failed' && Boolean(onRollbackToEntry) && !doesMealMatchHistorySnapshot(meal, ev);
        const photosUnrecorded = hasVersion && !ev.photosSnapshot && versionIdx !== 0 && Object.keys(photoStore).length > 0;
        const isCoach =
          ev.kind === 'coach_edit' ||
          ev.kind === 'coach_ai' ||
          ev.kind === 'coach_feedback';
        const isFailed = ev.kind === 'ai_failed';
        const isHighlighted = highlightedEventId === ev.id;
        const photos = (ev.aiDetail?.photos || [])
          .map((meta, idx) => {
            const url = pickHistoryPhotoUrl({
              hash: meta.hash,
              idx,
              photoStore,
              retryDataUrl: ev.aiDetail?.retryDraftPayload?.photos?.[idx]?.dataUrl,
              mealPhotoUrls: meal?.photoDataUrls,
              isLatestPhotoEvent: ev.id === latestPhotoEventId,
            });
            if (!url) return null;
            return {
              url,
              caption: meta.labelProductName
                ? `${ANGLE_BADGE[meta.angle]} · מוצר: ${meta.labelProductName}`
                : ANGLE_BADGE[meta.angle],
              meta,
            };
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x));

        const sentPhotos = ev.aiDetail?.photos?.length || 0;

        return (
          <React.Fragment key={ev.id}>
          {showDays && dayKeys[evIdx] !== '' && dayKeys[evIdx] !== dayKeys[evIdx - 1] && (
            <div style={{ fontSize: 12.5, fontWeight: 800, color: 'var(--text-2)', paddingInline: 4, paddingTop: evIdx > 0 ? 6 : 0 }}>
              {historyDayTitle(dayKeys[evIdx])}
            </div>
          )}
          <div
            className="pro-card"
            style={{
              borderRadius: 22,
              padding: '14px 15px',
              background: isHighlighted
                ? 'var(--accent-soft)'
                : isFailed
                ? 'rgba(239, 68, 68, 0.08)'
                : 'var(--card)',
              border: isHighlighted
                ? '1.5px solid var(--accent)'
                : isFailed
                ? '1px solid rgba(239, 68, 68, 0.38)'
                : isCoach
                ? '1.5px solid rgba(214, 125, 9, 0.45)'
                : '1px solid var(--line)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              color: 'var(--text)',
            }}
          >
            {/* כותרת האירוע + דלתא קלורית */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <span
                  aria-hidden
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: '50%',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: isFailed
                      ? 'rgba(239, 68, 68, 0.14)'
                      : isCoach || ev.aiDetail
                      ? 'var(--accent-soft)'
                      : 'var(--fill-1)',
                    color: isFailed
                      ? 'var(--danger-text)'
                      : isCoach || ev.aiDetail
                      ? 'var(--accent-orange-bright)'
                      : 'var(--text-2)',
                    flexShrink: 0,
                  }}
                >
                  {isFailed ? (
                    <AlertTriangle size={14} />
                  ) : ev.aiDetail ? (
                    <Sparkles size={14} />
                  ) : (
                    <User size={14} />
                  )}
                </span>
                <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--text)' }}>
                  {isCoach ? `המאמן ${ev.actorName}` : ev.actorName || 'לפני התיעוד'}
                </span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: '2px 9px',
                    borderRadius: 999,
                    background: isCoach
                      ? 'var(--accent-soft)'
                      : isFailed
                      ? 'rgba(239, 68, 68, 0.12)'
                      : 'var(--fill-1)',
                    border: isCoach
                      ? '1px solid rgba(214, 125, 9, 0.32)'
                      : '1px solid var(--line)',
                    color: isCoach
                      ? 'var(--accent-orange-bright)'
                      : isFailed
                      ? 'var(--danger-text)'
                      : 'var(--text-2)',
                  }}
                >
                  {KIND_LABELS[ev.kind] || ev.kind}
                </span>
                {typeof ev.deltaCalories === 'number' && ev.deltaCalories !== 0 && (
                  <span
                    className="num-mono"
                    style={{
                      fontSize: 11.5,
                      fontWeight: 700,
                      padding: '2px 8px',
                      borderRadius: 999,
                      background:
                        ev.deltaCalories > 0
                          ? 'rgba(34, 197, 94, 0.12)'
                          : 'rgba(245, 158, 11, 0.14)',
                      color:
                        ev.deltaCalories > 0 ? 'var(--ok-text)' : 'var(--warn-text)',
                    }}
                    dir="ltr"
                  >
                    {ev.deltaCalories > 0 ? `+${ev.deltaCalories}` : ev.deltaCalories} קק״ל
                  </span>
                )}
              </div>

              <span
                className="num-mono"
                style={{
                  fontSize: 11.5,
                  fontWeight: 600,
                  color: 'var(--text-3)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <Clock size={11} />
                <span>{historyTime(ev)}</span>
              </span>
            </div>

            <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)', lineHeight: 1.4 }}>
              {cleanDisplayText(ev.summary)}
            </div>

            {/* פירוט מה שנשלח ל-AI */}
            {ev.aiDetail?.prompt && (
              <div
                style={{
                  fontSize: 12.5,
                  color: 'var(--text-2)',
                  background: 'var(--fill-1)',
                  border: '1px solid var(--line)',
                  padding: '8px 11px',
                  borderRadius: 12,
                }}
              >
                <strong style={{ color: 'var(--text)' }}>נשלח:</strong> &quot;{cleanDisplayText(ev.aiDetail.prompt)}&quot;
              </div>
            )}
            {ev.aiDetail?.adjustmentPrompt && (
              <div
                style={{
                  fontSize: 12.5,
                  color: 'var(--text-2)',
                  background: 'var(--fill-1)',
                  border: '1px solid var(--line)',
                  padding: '8px 11px',
                  borderRadius: 12,
                }}
              >
                <strong style={{ color: 'var(--text)' }}>בקשת תיקון:</strong> &quot;{cleanDisplayText(ev.aiDetail.adjustmentPrompt)}&quot;
              </div>
            )}
            {ev.aiDetail?.chips && ev.aiDetail.chips.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {ev.aiDetail.chips.map((c) => (
                  <span
                    key={c}
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      padding: '2px 9px',
                      borderRadius: 999,
                      background: 'var(--fill-1)',
                      border: '1px solid var(--line)',
                      color: 'var(--text-2)',
                    }}
                  >
                    {cleanDisplayText(c)}
                  </span>
                ))}
              </div>
            )}

            {/* שאלות הבהרה ובחירת המשתמש */}
            {ev.aiDetail?.clarificationAnswers &&
              ev.aiDetail.clarificationAnswers.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--ok-text)', fontWeight: 600 }}>
                  <Check size={12} style={{ display: 'inline', marginLeft: 4 }} />
                  <strong>בחירתך בשאלת תווית:</strong>{' '}
                  {ev.aiDetail.clarificationAnswers
                    .map(
                      (a) =>
                        cleanDisplayText(
                          `${a.customProductName || a.selectedOption}${
                            a.gramsOrPortionText ? ` (${a.gramsOrPortionText})` : ''
                          }`
                        )
                    )
                    .join(', ')}
                </div>
              )}

            {/* The AI's own explanation of this scan, right after what was sent to it. */}
            {(() => {
              const expl = sanitizeAiScanExplanation(ev.aiDetail?.explanation);
              if (!expl) return null;
              return (
                <div
                  data-testid="history-ai-explanation"
                  style={{
                    fontSize: 12.5,
                    color: 'var(--text-2)',
                    background: 'var(--fill-1)',
                    border: '1px solid var(--line)',
                    padding: '8px 11px',
                    borderRadius: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    lineHeight: 1.45,
                  }}
                >
                  <div>
                    <strong style={{ color: 'var(--text)' }}>הסבר ה-AI:</strong>{' '}
                    {expl.summary ? cleanDisplayText(expl.summary) : null}
                  </div>
                  {(expl.reasons || []).length > 0 && (
                    <ul style={{ margin: 0, paddingInlineStart: 18, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      {(expl.reasons || []).map((r, i) => (
                        <li key={`${ev.id}-r-${i}`}>
                          <span style={{ fontWeight: 700, color: 'var(--text)' }}>{cleanDisplayText(r.name)}:</span>{' '}
                          {cleanDisplayText(r.text)}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })()}

            {/* גלריית תמונות לחיצה למסך מלא */}
            {photos.length > 0 && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {photos.map((p, idx) => (
                  <button
                    key={`${p.meta.hash}-${idx}`}
                    type="button"
                    onClick={() =>
                      setLightboxState({
                        images: photos.map((x) => ({ url: x.url, caption: x.caption })),
                        index: idx,
                      })
                    }
                    style={{
                      border: '1px solid var(--line)',
                      borderRadius: 14,
                      padding: 5,
                      background: 'var(--fill-1)',
                      cursor: 'pointer',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <ResilientImage
                      src={p.url}
                      alt={p.caption}
                      style={{
                        width: 64,
                        height: 64,
                        objectFit: 'cover',
                        borderRadius: 10,
                      }}
                    />
                    <span
                      style={{
                        fontSize: 10.5,
                        color: 'var(--text-2)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                      }}
                    >
                      <ImageIcon size={10} />
                      {p.caption}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {sentPhotos > photos.length && loadState === 'ready' && !ev.lite && (
              <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
                {photos.length === 0 && sentPhotos === 1 ? 'התמונה כבר לא שמורה' : 'חלק מהתמונות כבר לא שמורות'}
              </div>
            )}

            {/* פירוט שינויים + כפתור שחזור לפריטים שנמחקו ע"י מאמן */}
            {ev.itemChanges && ev.itemChanges.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {ev.itemChanges.map((ch, idx) => {
                  // grouped into a dish: not a deletion (no restore button, see MealHistoryItemChange.movedIntoItemId)
                  const moved =
                    (ch.changeKind === 'removed' && Boolean(ch.movedIntoItemId || ch.ungrouped)) ||
                    (ch.changeKind === 'added' && Boolean(ch.movedOutOfItemId));
                  const badgeCol =
                    ch.changeKind === 'added' && !moved
                      ? 'var(--ok-text)'
                      : ch.changeKind === 'removed' && !moved
                      ? 'var(--danger-text)'
                      : 'var(--info-text)';
                  const badgeSym = moved
                    ? '↪'
                    : ch.changeKind === 'added'
                      ? '+'
                      : ch.changeKind === 'removed'
                      ? '−'
                      : '~';
                  return (
                    <div
                      key={`${ch.itemId}-${idx}`}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 12.5,
                        padding: '8px 11px',
                        borderRadius: 14,
                        background: 'var(--fill-1)',
                        border: '1px solid var(--line)',
                        color: 'var(--text)',
                      }}
                    >
                      <span style={{ lineHeight: 1.45 }}>
                        <strong style={{ color: badgeCol, marginInlineEnd: 4 }}>
                          {badgeSym}
                        </strong>
                        <strong>{cleanDisplayText(ch.name)}</strong>{' '}
                        <span style={{ color: 'var(--text-2)' }}>· {ch.summary}</span>
                        {ch.prevSummary && ch.changeKind === 'updated' && (
                          <span style={{ color: 'var(--text-3)' }}>
                            {' '}
                            (קודם: {ch.prevSummary})
                          </span>
                        )}
                      </span>

                      {ch.changeKind === 'removed' &&
                        ch.removedItem &&
                        !idsInMeal.has(ch.itemId) &&
                        onRestoreCoachDeletedItem && (
                          <button
                            type="button"
                            disabled={busyId === `${ev.id}-${ch.itemId}`}
                            onClick={async () => {
                              setBusyId(`${ev.id}-${ch.itemId}`);
                              try {
                                await onRestoreCoachDeletedItem({
                                  historyEventId: ev.id,
                                  itemId: ch.itemId,
                                });
                              } finally {
                                setBusyId(null);
                              }
                            }}
                            className="btn-volt"
                            style={{
                              minHeight: 30,
                              height: 30,
                              padding: '0 12px',
                              fontSize: 12,
                              fontWeight: 700,
                              cursor: 'pointer',
                              flexShrink: 0,
                            }}
                          >
                            שחזר
                          </button>
                        )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* פעולות תחתונות: שלח שוב בשגיאה / Rollback לנקודה בזמן */}
            {hasVersion && openVersionId === ev.id && (
              <MealVersionDetails
                meal={meal}
                ev={ev}
                older={olderVersion}
                isNewestVersion={versionIdx === 0}
                onOpenPhotos={(images, index) => setLightboxState({ images, index })}
              />
            )}
            {confirmRollbackId === ev.id && canRollback && (
              <div role="alert" style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--warn-text)' }}>
                יש שינויים שלא נשמרו. להחזיר בכל זאת?
              </div>
            )}
            {((isFailed && onRetryFailed) || hasVersion) && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingTop: 2 }}>
                {isFailed && onRetryFailed && (
                  <button
                    type="button"
                    // the draft to send again comes with the full history
                    disabled={Boolean(ev.lite) && loadState !== 'ready'}
                    onClick={() => onRetryFailed(ev.aiDetail?.retryDraftPayload, ev)}
                    className="btn-volt"
                    style={{
                      minHeight: 36,
                      height: 36,
                      padding: '0 14px',
                      fontSize: 12.5,
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      cursor: 'pointer',
                    }}
                  >
                    <RotateCcw size={13} />
                    <span>שלח שוב</span>
                  </button>
                )}

                {hasVersion && (
                  <button
                    type="button"
                    aria-expanded={openVersionId === ev.id}
                    onClick={() => setOpenVersionId((prev) => (prev === ev.id ? null : ev.id))}
                    className="btn-surface"
                    style={{
                      height: 34,
                      padding: '0 13px',
                      fontSize: 12,
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <ChevronDown
                      size={13}
                      style={{ transform: openVersionId === ev.id ? 'rotate(180deg)' : undefined, transition: 'transform .15s' }}
                    />
                    <span>מה היה בארוחה</span>
                  </button>
                )}
                {canRollback && onRollbackToEntry && (
                  <button
                    type="button"
                    disabled={busyId === ev.id}
                    onClick={async () => {
                      if (hasUnsavedChanges && confirmRollbackId !== ev.id) {
                        setConfirmRollbackId(ev.id);
                        return;
                      }
                      setConfirmRollbackId(null);
                      setBusyId(ev.id);
                      try {
                        await onRollbackToEntry(ev.id);
                      } finally {
                        setBusyId(null);
                      }
                    }}
                    className="btn-surface"
                    style={{
                      height: 34,
                      padding: '0 13px',
                      fontSize: 12,
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <RotateCcw size={12} />
                    <span>
                      {busyId === ev.id ? 'משחזר...' : confirmRollbackId === ev.id ? 'כן, להחזיר' : 'החזר למצב זה'}
                    </span>
                  </button>
                )}
                {canRollback && confirmRollbackId === ev.id && (
                  <button
                    type="button"
                    onClick={() => setConfirmRollbackId(null)}
                    className="btn-surface"
                    style={{ height: 34, padding: '0 13px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                  >
                    ביטול
                  </button>
                )}
                {canRollback && photosUnrecorded && (
                  <span style={{ alignSelf: 'center', fontSize: 11.5, color: 'var(--text-3)' }}>(תמונות לא תועדו בגרסה זו)</span>
                )}
              </div>
            )}
          </div>
          </React.Fragment>
        );
      })}

      {/* צפייה במסך מלא בתמונות מההיסטוריה (כפתור סגירה מעל אזור הבטוח של המכשיר) */}
      <ImageLightbox
        images={lightboxState?.images.map((im) => im.url) ?? []}
        captions={lightboxState?.images.map((im) => im.caption) ?? []}
        index={lightboxState ? lightboxState.index : null}
        onIndexChange={(next) => setLightboxState((prev) => (prev ? { ...prev, index: next } : prev))}
        onClose={() => setLightboxState(null)}
        zIndex={340}
        alt="תצוגת ארוחה במסך מלא"
      />
    </div>
  );
}
