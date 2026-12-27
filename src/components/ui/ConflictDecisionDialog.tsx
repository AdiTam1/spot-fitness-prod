'use client';

import React, { useEffect, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { DecisionChoice, DecisionRequest } from '@/lib/decisionPrompt';
import {
  sumLite,
  type ConflictChangeLite,
  type ConflictEventLite,
  type ConflictItemLite,
  liteToFood,
} from '@/lib/conflictDetail';
import { displayAmountLabel } from '@/lib/compositeDishes';

const OVERLAY_Z = 9990;
const TZ = 'Asia/Jerusalem';

/** "יום ד׳ 02/12/2026" for a YYYY-MM-DD date or an ISO timestamp (shown in Israel time). */
export function formatDayHe(value?: string): string {
  if (!value) return '';
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00Z`) : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const weekday = d.toLocaleDateString('he-IL', { weekday: 'short', timeZone: TZ });
  // assembled from parts so every WebView prints the same DD.MM.YYYY
  const parts = new Intl.DateTimeFormat('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ }).formatToParts(d);
  const pick = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${weekday} ${pick('day')}.${pick('month')}.${pick('year')}`;
}

/** "10:42" in Israel time for an ISO timestamp. */
export function formatTimeHe(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ });
}

const KIND_SYMBOL: Record<ConflictChangeLite['kind'], { sym: string; color: string }> = {
  added: { sym: '+', color: 'var(--ok-text)' },
  updated: { sym: '~', color: 'var(--info-text, var(--text-2))' },
  removed: { sym: '−', color: 'var(--danger-text)' },
};

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 700, color: 'var(--text)' }}>{title}</h3>
        {hint && <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function ChangeRow({ change }: { change: ConflictChangeLite }) {
  const k = KIND_SYMBOL[change.kind];
  return (
    <div style={{ display: 'flex', gap: 8, fontSize: 13, lineHeight: 1.5 }}>
      <strong style={{ color: k.color, width: 14, flexShrink: 0, textAlign: 'center' }}>{k.sym}</strong>
      <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <strong>
          <bdi>{change.name}</bdi>
        </strong>
        {change.kind === 'updated' && change.prevSummary ? (
          <>
            <span style={{ color: 'var(--text-2)' }}>
              <span style={{ color: 'var(--text-3)' }}>היה: </span>
              <bdi>{change.prevSummary}</bdi>
            </span>
            <span style={{ color: 'var(--text-2)' }}>
              <span style={{ color: 'var(--text-3)' }}>עכשיו: </span>
              <bdi>{change.summary}</bdi>
            </span>
          </>
        ) : (
          <span style={{ color: 'var(--text-2)' }}>
            <bdi>{change.summary}</bdi>
          </span>
        )}
      </span>
    </div>
  );
}

function ChangeList({ changes, empty }: { changes: ConflictChangeLite[]; empty?: string }) {
  if (changes.length === 0) {
    return empty ? <span style={{ fontSize: 12.5, color: 'var(--text-3)' }}>{empty}</span> : null;
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      {changes.map((c, i) => (
        <ChangeRow key={`${c.name}-${i}`} change={c} />
      ))}
    </div>
  );
}

const box: React.CSSProperties = {
  border: '1px solid var(--line)',
  background: 'var(--fill-1)',
  borderRadius: 16,
  padding: '10px 12px',
};

function EventBlock({ event }: { event: ConflictEventLite }) {
  const when = [formatDayHe(event.timestamp), formatTimeHe(event.timestamp)].filter(Boolean).join(' · ');
  return (
    <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', fontSize: 12.5 }}>
        <strong>
          <bdi>{event.actorName}</bdi>
        </strong>
        <span style={{ color: 'var(--text-3)' }}>
          <bdi>{when}</bdi>
        </span>
      </div>
      <div style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.5 }}>{event.summary}</div>
      <ChangeList changes={event.changes} />
    </div>
  );
}

/** One full version of the meal: every item, the totals, and what differs from the version the user started from. */
function VersionPanel({
  title,
  badge,
  tone,
  items,
  mealTime,
  base,
  changes,
}: {
  title: string;
  badge?: string;
  tone: 'mine' | 'theirs' | 'base';
  items: ConflictItemLite[];
  mealTime?: string;
  base?: ConflictItemLite[];
  changes: ConflictChangeLite[];
}) {
  const totals = sumLite(items);
  const kindById = new Map(changes.filter((c) => c.id).map((c) => [c.id as string, c.kind]));
  const kindByName = new Map(changes.filter((c) => !c.id).map((c) => [c.name, c.kind]));
  const removed = changes.filter((c) => c.kind === 'removed');
  const border = tone === 'mine' ? '1.5px solid var(--accent)' : '1px solid var(--line-2)';
  return (
    <div style={{ ...box, border, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 14 }}>{title}</strong>
        {badge && <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>{badge}</span>}
      </div>
      {mealTime && <span style={{ fontSize: 12, color: 'var(--text-3)' }}>שעת הארוחה: {mealTime}</span>}
      {items.length === 0 && removed.length === 0 ? (
        <span style={{ fontSize: 13, color: 'var(--text-3)' }}>הארוחה ריקה בגרסה הזו</span>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {items.map((it, idx) => {
            const kind = base ? kindById.get(it.id) ?? kindByName.get(it.name) : undefined;
            return (
              <div
                key={`${it.id}-${idx}`}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '6px 0',
                  borderTop: idx === 0 ? 'none' : '1px solid var(--line)',
                  fontSize: 13,
                }}
              >
                <span style={{ minWidth: 0 }}>
                  <strong>
                    <bdi>{it.name}</bdi>
                  </strong>{' '}
                  {kind === 'added' && <span style={{ color: 'var(--ok-text)', fontSize: 11.5, fontWeight: 700 }}>חדש</span>}
                  {kind === 'updated' && <span style={{ color: 'var(--accent-orange-bright)', fontSize: 11.5, fontWeight: 700 }}>שונה</span>}
                  <div style={{ color: 'var(--text-3)', fontSize: 12, display: 'flex', flexWrap: 'wrap', columnGap: 10, rowGap: 0 }}>
                    <bdi>{Math.round(it.grams)}g</bdi>
                    {it.unitLabel && it.unitLabel !== 'גרם' ? (
                      <bdi>{displayAmountLabel(liteToFood(it))}</bdi>
                    ) : null}
                    {it.itemTime ? <bdi>שעה {it.itemTime}</bdi> : null}
                    <bdi>ח׳ {it.protein}g</bdi>
                    <bdi>פ׳ {it.carbs}g</bdi>
                    <bdi>ש׳ {it.fat}g</bdi>
                  </div>
                </span>
                <span className="num-mono" dir="ltr" style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>
                  {it.calories} קק״ל
                </span>
              </div>
            );
          })}
          {removed.map((c, i) => (
            <div
              key={`rm-${c.name}-${i}`}
              style={{ padding: '6px 0', borderTop: items.length === 0 && i === 0 ? 'none' : '1px solid var(--line)', fontSize: 12.5, color: 'var(--danger-text)', textDecoration: 'line-through' }}
            >
              <bdi>{c.name}</bdi>{' '}<span style={{ textDecoration: 'none', display: 'inline-block' }}>(הוסר בגרסה הזו)</span>
            </div>
          ))}
        </div>
      )}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
          paddingTop: 8,
          borderTop: '1px solid var(--line-2)',
          fontSize: 12.5,
          fontWeight: 700,
        }}
      >
        <span className="num-mono" dir="ltr">
          {totals.calories} קק״ל
        </span>
        <span style={{ color: 'var(--text-2)', fontWeight: 600, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <bdi>ח׳ {totals.protein}g</bdi>
          <bdi>פ׳ {totals.carbs}g</bdi>
          <bdi>ש׳ {totals.fat}g</bdi>
        </span>
      </div>
    </div>
  );
}

function copyFor(req: DecisionRequest) {
  if (req.editor === 'own_device') {
    return {
      other: 'המכשיר האחר',
      title: 'הארוחה עודכנה ממכשיר אחר שלך',
      intro:
        'בזמן שהשינוי שלך חיכה לשמירה, אותה ארוחה עודכנה ממכשיר אחר שמחובר לחשבון שלך (או דרך סוכן AI), והמכשיר הזה עוד לא ראה את העדכון. אי אפשר לשמור את שני השינויים יחד: הגרסה שתבחר תהיה העדכנית, והגרסה השנייה תישמר בהיסטוריית הארוחה וניתן יהיה להחזיר אותה בכל רגע.',
      keepTitle: 'הגרסה מהמכשיר הזה תהיה העדכנית',
      keepDesc: 'הגרסה מהמכשיר האחר תישמר בהיסטוריה וניתן יהיה להחזיר אותה.',
      takeTitle: 'הגרסה מהמכשיר האחר תישאר העדכנית',
      takeDesc: 'הגרסה מהמכשיר הזה תישמר בהיסטוריה וניתן יהיה להחזיר אותה.',
      note: 'אפשר גם לעזוב את האפליקציה: השינוי שלך שמור במכשיר, וההחלטה תתבקש שוב כשתחזור.',
    };
  }
  const coach = req.editor === 'coach' || req.editor === 'other_coach';
  const other = req.editor === 'coach' ? 'המאמן' : req.editor === 'other_coach' ? 'מאמן אחר' : 'המתאמן';
  return {
    other,
    title: `${other} עדכן את הארוחה בזמן שערכת אותה`,
    intro: `בזמן שהשינוי שלך חיכה לשמירה, ${other} ${coach ? 'ערך את' : 'עדכן את'} אותה ארוחה${coach ? ' (או הוסיף משוב)' : ''}. אי אפשר לשמור את שני השינויים יחד: הגרסה שתבחר תהיה העדכנית, והגרסה השנייה תישמר בהיסטוריית הארוחה וניתן יהיה להחזיר אותה בכל רגע.`,
    keepTitle: 'הגרסה שלי תהיה העדכנית',
    keepDesc: `הגרסה של ${other} תישמר בהיסטוריה וניתן יהיה להחזיר אותה.`,
    takeTitle: `הגרסה של ${other} תישאר העדכנית`,
    takeDesc: 'הגרסה שלי תישמר בהיסטוריה וניתן יהיה להחזיר אותה.',
    note: 'אפשר גם לעזוב את האפליקציה: השינוי שלך שמור במכשיר, וההחלטה תתבקש שוב כשתחזור.',
  };
}

/**
 * The dialog. Presentational on purpose (the host wires it to the store): a dark scrim over the whole app, no
 * close button, no backdrop dismissal, Escape swallowed, focus kept inside. The only way out is one of the two
 * answers, and it shows everything needed to choose: who changed what and when, what the user changed, what the
 * meal looked like before, and the complete meal in each version.
 */
export function ConflictDecisionDialog({
  request,
  waiting,
  busy,
  onAnswer,
}: {
  request: DecisionRequest;
  waiting: number;
  busy: boolean;
  onAnswer: (choice: DecisionChoice) => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const copy = copyFor(request);
  const detail = request.detail;
  const mealName = detail?.mealName || request.mealLabel;

  useEffect(() => {
    cardRef.current?.focus();
  }, [request.id]);

  const trapTab = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const focusables = Array.from(
      cardRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), summary') ?? []
    );
    if (focusables.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === cardRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const optionBase: React.CSSProperties = {
    width: '100%',
    minHeight: 60,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 3,
    padding: '10px 16px',
    borderRadius: 20,
    textAlign: 'start',
    cursor: busy ? 'default' : 'pointer',
    color: 'var(--text)',
    font: 'inherit',
    opacity: busy ? 0.6 : 1,
  };

  const subtitle = [mealName ? `"${mealName}"` : '', formatDayHe(detail?.date), detail?.theirs.mealTime || detail?.mine.mealTime ? `שעה ${detail?.mine.mealTime || detail?.theirs.mealTime}` : '']
    .filter(Boolean)
    .join(' · ');
  const mineTime = [formatDayHe(detail?.mine.editedAt), formatTimeHe(detail?.mine.editedAt)].filter(Boolean).join(' · ');
  const theirsTime = [formatDayHe(detail?.theirs.updatedAt), formatTimeHe(detail?.theirs.updatedAt)].filter(Boolean).join(' · ');

  return (
    <div
      className="decision-overlay"
      // swallow every tap on the scrim: it must neither close anything nor reach the app underneath
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: OVERLAY_Z,
        background: 'rgba(0, 0, 0, 0.74)',
        WebkitBackdropFilter: 'blur(6px)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 'calc(12px + var(--sa-top, 0px)) 12px calc(12px + var(--sa-bottom, 0px))',
        overscrollBehavior: 'contain',
        touchAction: 'pan-y',
      }}
    >
      <div
        ref={cardRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="decision-title"
        aria-describedby="decision-body"
        tabIndex={-1}
        onKeyDown={trapTab}
        className="decision-card"
        style={{
          width: '100%',
          maxWidth: 520,
          maxHeight: '100%',
          background: 'var(--card)',
          color: 'var(--text)',
          border: '1px solid var(--line-2)',
          borderRadius: 'var(--radius-card-lg, 28px)',
          boxShadow: '0 28px 70px rgba(0, 0, 0, 0.55)',
          display: 'flex',
          flexDirection: 'column',
          outline: 'none',
          overflow: 'hidden',
        }}
      >
        <div style={{ padding: '18px 20px 12px', display: 'flex', alignItems: 'center', gap: 12 }}>
          <span
            aria-hidden
            style={{
              width: 46,
              height: 46,
              flexShrink: 0,
              borderRadius: 15,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'var(--accent-soft)',
              border: '1px solid rgba(214, 125, 9, 0.32)',
              color: 'var(--accent-orange-bright)',
            }}
          >
            <AlertTriangle size={23} strokeWidth={2.2} />
          </span>
          <div style={{ minWidth: 0 }}>
            <h2 id="decision-title" style={{ margin: 0, fontSize: 18, fontWeight: 700, lineHeight: 1.3 }}>
              {copy.title}
            </h2>
            {subtitle && (
              <div style={{ marginTop: 2, fontSize: 12.5, color: 'var(--text-3)' }}>
                <bdi>{subtitle}</bdi>
              </div>
            )}
          </div>
        </div>

        <div
          className="decision-scroll"
          style={{
            padding: '0 20px 14px',
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
            minHeight: 0,
          }}
        >
          <p id="decision-body" style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: 'var(--text-2)' }}>
            {copy.intro}
          </p>

          {detail && (
            <>
              <Section
                title={`מה שינה ${copy.other}`}
                hint={detail.events.length > 0 ? 'מהעריכה האחרונה לראשונה' : undefined}
              >
                {detail.theirs.feedback && (
                  <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }}>
                    <strong style={{ fontSize: 12.5 }}>
                      משוב המאמן{detail.theirs.feedback.author ? ` (${detail.theirs.feedback.author})` : ''}
                    </strong>
                    <span style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                      <bdi>{detail.theirs.feedback.text}</bdi>
                    </span>
                    <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                      המשוב נשאר בארוחה בכל מקרה.
                    </span>
                  </div>
                )}
                {detail.events.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {detail.events.map((ev) => (
                      <EventBlock key={ev.id} event={ev} />
                    ))}
                  </div>
                ) : (
                  <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <ChangeList
                      changes={detail.theirsChanges}
                      empty="לא התקבל פירוט של העריכה. הגרסה המלאה מוצגת למטה."
                    />
                  </div>
                )}
              </Section>

              <Section title="מה ערכת אתה" hint={mineTime ? `בוצע: ${mineTime}` : undefined}>
                <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <ChangeList
                    changes={detail.mineChanges}
                    empty={detail.base ? 'לא זוהו שינויים בפריטים לעומת מה שראית.' : 'הגרסה שלך מוצגת במלואה למטה.'}
                  />
                </div>
              </Section>

              <Section title="הארוחה המלאה בכל גרסה">
                {detail.base && (
                  <details open style={{ display: 'block' }}>
                    <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 700, padding: '4px 0', color: 'var(--text-2)' }}>
                      מה שהיה לפני העריכות ({detail.base.items.length} פריטים · {sumLite(detail.base.items).calories} קק״ל)
                    </summary>
                    <div style={{ marginTop: 8 }}>
                      <VersionPanel
                        title="לפני העריכות (מה שראית)"
                        tone="base"
                        items={detail.base.items}
                        mealTime={detail.base.mealTime}
                        changes={[]}
                      />
                    </div>
                  </details>
                )}
                <VersionPanel
                  title="הגרסה שלך"
                  badge={mineTime || undefined}
                  tone="mine"
                  items={detail.mine.items}
                  mealTime={detail.mine.mealTime}
                  base={detail.base?.items}
                  changes={detail.mineChanges}
                />
                <VersionPanel
                  title={`הגרסה של ${copy.other}`}
                  badge={theirsTime || undefined}
                  tone="theirs"
                  items={detail.theirs.items}
                  mealTime={detail.theirs.mealTime}
                  base={detail.base?.items}
                  changes={detail.theirsChanges}
                />
              </Section>
            </>
          )}

          <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--text-3)' }}>{copy.note}</p>
          {waiting > 0 && (
            <p style={{ margin: 0, fontSize: 12, fontWeight: 700, color: 'var(--accent-orange-bright)' }}>
              {waiting === 1 ? 'עוד החלטה אחת ממתינה אחרי זו' : `עוד ${waiting} החלטות ממתינות אחרי זו`}
            </p>
          )}
        </div>

        <div
          style={{
            padding: '12px 20px 18px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            borderTop: '1px solid var(--line-2)',
            background: 'var(--card)',
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            className="decision-option"
            disabled={busy}
            onClick={() => onAnswer('keep_mine')}
            style={{ ...optionBase, background: 'var(--accent-soft)', border: '1.5px solid var(--accent)' }}
          >
            <span style={{ fontSize: 15, fontWeight: 700 }}>{copy.keepTitle}</span>
            <span style={{ fontSize: 12.5, lineHeight: 1.45, color: 'var(--text-2)' }}>{copy.keepDesc}</span>
          </button>
          <button
            type="button"
            className="decision-option"
            disabled={busy}
            onClick={() => onAnswer('take_theirs')}
            style={{ ...optionBase, background: 'var(--fill-1)', border: '1px solid var(--line-2)' }}
          >
            <span style={{ fontSize: 15, fontWeight: 700 }}>{copy.takeTitle}</span>
            <span style={{ fontSize: 12.5, lineHeight: 1.45, color: 'var(--text-2)' }}>{copy.takeDesc}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
