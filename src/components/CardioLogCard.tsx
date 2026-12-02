'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Check, Pencil, Plus, Trash2 } from 'lucide-react';
import type { CardioIntensity, CardioSession, DailyCardioLog } from '@/types/nutrition';
import {
  CARDIO_INTENSITIES,
  CARDIO_INTENSITY_META,
  LEGACY_CARDIO_SESSION_ID,
  MAX_CARDIO_DAY_MINUTES,
  MAX_CARDIO_DISTANCE_KM,
  MAX_CARDIO_SESSIONS_PER_DAY,
  MAX_CARDIO_SESSION_MINUTES,
  buildCardioLog,
  cardioPaceLabel,
  cardioSpeedKmh,
  checkCardioSpeed,
  formatCardioSession,
  formatKm,
  getCardioSessions,
  newCardioSessionId,
} from '@/lib/cardio';
import { parseOptionalDecimal, sanitizeDecimalInput, sanitizeIntegerInput } from '@/lib/numericInput';

interface CardioLogCardProps {
  log?: DailyCardioLog;
  /** Coach-defined default duration, pre-filled in the form. */
  defaultMinutes: number;
  weekMinutes: number;
  weekKm: number;
  weekTargetMinutes: number;
  isBlockedDay?: boolean;
  /** Receives the full, already-normalized cardio log for the day (replaces the stored one). */
  onChange: (next: DailyCardioLog) => Promise<void> | void;
}

const QUICK_MINUTES = [20, 30, 45, 60];

export function CardioLogCard({
  log,
  defaultMinutes,
  weekMinutes,
  weekKm,
  weekTargetMinutes,
  isBlockedDay = false,
  onChange,
}: CardioLogCardProps) {
  const sessions = useMemo(() => getCardioSessions(log), [log]);
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [intensity, setIntensity] = useState<CardioIntensity>('slow-walk');
  const [minutesText, setMinutesText] = useState('');
  const [kmText, setKmText] = useState('');
  const [saving, setSaving] = useState(false);

  // The day may become blocked while the form is open (data refresh): close it.
  useEffect(() => {
    if (isBlockedDay) {
      setOpen(false);
      setEditingId(null);
    }
  }, [isBlockedDay]);

  const dayMinutes = sessions.reduce((sum, s) => sum + s.durationMinutes, 0);
  const dayKm = sessions.reduce((sum, s) => sum + (s.distanceKm ?? 0), 0);
  const startDefault = Math.min(300, Math.max(5, Math.round(defaultMinutes || 30)));

  const openNew = () => {
    if (isBlockedDay) return;
    setEditingId(null);
    setIntensity('slow-walk');
    setMinutesText(String(startDefault));
    setKmText('');
    setOpen(true);
  };

  const openEdit = (s: CardioSession) => {
    if (isBlockedDay) return;
    setEditingId(s.id);
    setIntensity(s.intensity);
    setMinutesText(String(s.durationMinutes));
    setKmText(s.distanceKm ? String(s.distanceKm) : '');
    setOpen(true);
  };

  // Tap a saved session to open it for editing; tap the same one again to close the form.
  const toggleEdit = (s: CardioSession) => {
    if (open && editingId === s.id) {
      setOpen(false);
      setEditingId(null);
      return;
    }
    openEdit(s);
  };

  const minutes = minutesText === '' ? NaN : Number(minutesText);
  const kmParsed = kmText.trim() === '' ? undefined : parseOptionalDecimal(kmText);
  // Same 2-decimal rounding the server applies, so validation matches what gets stored.
  const kmRaw = kmParsed === undefined ? undefined : Math.round(kmParsed * 100) / 100;
  const otherMinutes = sessions
    .filter((s) => s.id !== editingId)
    .reduce((sum, s) => sum + s.durationMinutes, 0);

  let error = '';
  if (!(minutes >= 1) || minutes > MAX_CARDIO_SESSION_MINUTES) {
    error = `משך הפעילות חייב להיות בין 1 ל-${MAX_CARDIO_SESSION_MINUTES} דקות`;
  } else if (otherMinutes + minutes > MAX_CARDIO_DAY_MINUTES) {
    error = 'סך הדקות ביום חורג מ-24 שעות';
  } else if (kmText.trim() !== '' && (kmRaw === undefined || kmRaw < 0.1 || kmRaw > MAX_CARDIO_DISTANCE_KM)) {
    error = `מרחק חייב להיות בין 0.1 ל-${MAX_CARDIO_DISTANCE_KM} ק״מ`;
  } else if (
    sessions.length >= MAX_CARDIO_SESSIONS_PER_DAY &&
    !(editingId && sessions.some((s) => s.id === editingId))
  ) {
    error = `אפשר לתעד עד ${MAX_CARDIO_SESSIONS_PER_DAY} פעילויות ביום`;
  }

  const check = !error && kmRaw !== undefined ? checkCardioSpeed(intensity, minutes, kmRaw) : 'none';
  if (check === 'impossible') error = 'המרחק לא מתאים למשך הפעילות (מהירות לא הגיונית). בדוק את הנתונים';
  const speed = !error && kmRaw !== undefined ? cardioSpeedKmh(minutes, kmRaw) : undefined;
  const pace = !error && kmRaw !== undefined ? cardioPaceLabel(minutes, kmRaw) : undefined;
  const isRun = CARDIO_INTENSITY_META[intensity].mode === 'run';

  const commit = async (nextSessions: CardioSession[]) => {
    setSaving(true);
    try {
      await Promise.resolve(onChange(buildCardioLog(nextSessions)));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (error || saving || isBlockedDay) return;
    const session: CardioSession = {
      id: editingId ?? newCardioSessionId(),
      intensity,
      durationMinutes: Math.round(minutes),
      ...(kmRaw !== undefined ? { distanceKm: kmRaw } : {}),
    };
    // If the edited session vanished meanwhile (e.g. the coach removed it), add instead of dropping the save.
    const next =
      editingId && sessions.some((s) => s.id === editingId)
        ? sessions.map((s) => (s.id === editingId ? session : s))
        : [...sessions, session];
    try {
      await commit(next);
      setOpen(false);
      setEditingId(null);
    } catch {
      // keep the form open so the user can retry
    }
  };

  const handleRemove = async (id: string) => {
    if (saving || isBlockedDay) return;
    try {
      await commit(sessions.filter((s) => s.id !== id));
    } catch {
      // ignore: the optimistic state is rolled back by the data layer
    }
    if (editingId === id) {
      setOpen(false);
      setEditingId(null);
    }
  };

  const stepMinutes = (delta: number) => {
    const base = Number.isFinite(minutes) ? minutes : startDefault;
    setMinutesText(String(Math.min(MAX_CARDIO_SESSION_MINUTES, Math.max(1, Math.round(base + delta)))));
  };

  const chipStyle = (selected: boolean): React.CSSProperties => ({
    height: 40,
    padding: '0 10px',
    borderRadius: 14,
    fontFamily: 'inherit',
    fontSize: 13,
    fontWeight: selected ? 700 : 400,
    cursor: isBlockedDay ? 'not-allowed' : 'pointer',
    opacity: isBlockedDay ? 0.45 : 1,
    border: selected ? 'none' : '1px solid var(--line-2)',
    background: selected ? 'var(--btn-primary)' : 'transparent',
    color: selected ? 'var(--btn-primary-text)' : 'var(--text)',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    whiteSpace: 'nowrap',
  });

  const quickMinutes = Array.from(new Set([...QUICK_MINUTES, startDefault])).sort((a, b) => a - b);
  const inputStyle: React.CSSProperties = {
    height: 44,
    borderRadius: 14,
    border: '1px solid var(--line-2)',
    background: 'transparent',
    color: 'var(--text)',
    fontSize: 16,
    fontWeight: 600,
    padding: '0 12px',
    outline: 'none',
    fontFamily: 'inherit',
    textAlign: 'center',
  };

  return (
    <div
      style={{
        padding: '12px 0',
        borderTop: '1px solid var(--line)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 15, fontWeight: 600 }}>הליכה / ריצה</span>
        <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
          השבוע{' '}
          <bdi dir="ltr" className="num-mono ltr-num">
            {weekTargetMinutes > 0 ? `${weekMinutes}/${weekTargetMinutes}` : weekMinutes}
          </bdi>{' '}
          דק׳
          {weekKm > 0 && (
            <>
              {' · '}
              <bdi dir="ltr" className="num-mono ltr-num">
                {formatKm(weekKm)}
              </bdi>{' '}
              ק״מ
            </>
          )}
        </span>
      </div>

      {sessions.length > 0 && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {sessions.map((s) => {
            const sp = cardioSpeedKmh(s.durationMinutes, s.distanceKm);
            const text =
              s.id === LEGACY_CARDIO_SESSION_ID && log?.label ? log.label : formatCardioSession(s);
            const isEditing = open && editingId === s.id;
            return (
              <li
                key={s.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  background: 'var(--surface-2)',
                  borderRadius: 14,
                  padding: '4px 6px 4px 10px',
                  outline: isEditing ? '2px solid var(--accent)' : 'none',
                  outlineOffset: -2,
                }}
              >
                <button
                  type="button"
                  disabled={isBlockedDay || saving}
                  onClick={() => toggleEdit(s)}
                  aria-expanded={isEditing}
                  aria-label={`ערוך: ${text}`}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    textAlign: 'start',
                    background: 'transparent',
                    border: 0,
                    color: 'var(--text)',
                    fontFamily: 'inherit',
                    fontSize: 14,
                    padding: '8px 0',
                    cursor: isBlockedDay ? 'not-allowed' : 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                  }}
                >
                  <span style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Pencil size={12} aria-hidden="true" />
                    {text}
                  </span>
                  {sp !== undefined && (
                    <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                      <bdi dir="ltr" className="num-mono ltr-num">
                        {sp}
                      </bdi>{' '}
                      קמ״ש
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`מחק: ${text}`}
                  disabled={isBlockedDay || saving}
                  onClick={() => void handleRemove(s.id)}
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: 999,
                    border: 0,
                    background: 'transparent',
                    color: 'var(--danger-text, #ef4444)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: isBlockedDay ? 'not-allowed' : 'pointer',
                    opacity: isBlockedDay ? 0.45 : 1,
                    flex: 'none',
                  }}
                >
                  <Trash2 size={18} aria-hidden="true" />
                </button>
              </li>
            );
          })}
          {sessions.length > 1 && (
            <li style={{ fontSize: 12, color: 'var(--text-2)' }}>
              סה״כ היום:{' '}
              <bdi dir="ltr" className="num-mono ltr-num">
                {dayMinutes}
              </bdi>{' '}
              דק׳
              {dayKm > 0 && (
                <>
                  {' · '}
                  <bdi dir="ltr" className="num-mono ltr-num">
                    {formatKm(dayKm)}
                  </bdi>{' '}
                  ק״מ
                </>
              )}
            </li>
          )}
        </ul>
      )}

      {!open && (
        <button
          type="button"
          disabled={isBlockedDay || sessions.length >= MAX_CARDIO_SESSIONS_PER_DAY}
          onClick={openNew}
          className="glass"
          style={{
            height: 44,
            borderRadius: 999,
            fontFamily: 'inherit',
            fontSize: 14,
            fontWeight: 600,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            cursor: isBlockedDay ? 'not-allowed' : 'pointer',
            opacity: isBlockedDay ? 0.45 : 1,
          }}
        >
          <Plus size={16} />
          {sessions.length > 0 ? 'הוסף פעילות נוספת' : 'הוסף הליכה / ריצה'}
        </button>
      )}

      {open && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            border: '1px solid var(--line-2)',
            borderRadius: 18,
            padding: 12,
          }}
        >
          <div role="radiogroup" aria-label="קצב הפעילות" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
            {CARDIO_INTENSITIES.map((key) => {
              const selected = intensity === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setIntensity(key)}
                  style={chipStyle(selected)}
                >
                  {selected && <Check size={14} strokeWidth={2.6} />}
                  {CARDIO_INTENSITY_META[key].label}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 13, color: 'var(--text-2)' }}>משך (דקות)</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button type="button" aria-label="פחות דקות" onClick={() => stepMinutes(-5)} style={{ ...chipStyle(false), width: 44, padding: 0, height: 44, borderRadius: 999, opacity: 1, cursor: 'pointer' }}>
                <bdi dir="ltr">−5</bdi>
              </button>
              <input
                type="text"
                inputMode="numeric"
                aria-label="משך הפעילות בדקות"
                dir="ltr"
                className="num-mono"
                value={minutesText}
                onChange={(e) => setMinutesText(sanitizeIntegerInput(e.target.value).slice(0, 3))}
                style={{ ...inputStyle, flex: 1, minWidth: 0 }}
              />
              <button type="button" aria-label="יותר דקות" onClick={() => stepMinutes(5)} style={{ ...chipStyle(false), width: 44, padding: 0, height: 44, borderRadius: 999, opacity: 1, cursor: 'pointer' }}>
                <bdi dir="ltr">+5</bdi>
              </button>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {quickMinutes.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMinutesText(String(m))}
                  style={{ ...chipStyle(Number(minutesText) === m), height: 34, borderRadius: 999, opacity: 1, cursor: 'pointer' }}
                >
                  <bdi dir="ltr" className="num-mono ltr-num">{m}</bdi>
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label htmlFor="cardio-km" style={{ fontSize: 13, color: 'var(--text-2)' }}>
              מרחק בק״מ (לא חובה)
            </label>
            <input
              id="cardio-km"
              type="text"
              inputMode="decimal"
              dir="ltr"
              className="num-mono"
              placeholder="לדוגמה 3.5"
              value={kmText}
              onChange={(e) => setKmText(sanitizeDecimalInput(e.target.value).slice(0, 6))}
              style={inputStyle}
            />
            {speed !== undefined && (
              <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                מהירות ממוצעת:{' '}
                <bdi dir="ltr" className="num-mono ltr-num">{speed}</bdi> קמ״ש
                {isRun && pace && (
                  <>
                    {' · קצב '}
                    <bdi dir="ltr" className="num-mono ltr-num">{pace}</bdi> לק״מ
                  </>
                )}
              </span>
            )}
            {(check === 'slow' || check === 'fast') && !error && (
              <span role="status" style={{ fontSize: 12, color: '#f59e0b' }}>
                {check === 'slow'
                  ? 'המהירות נמוכה מהרגיל לקצב שבחרת. אפשר לשמור, או לבחור קצב איטי יותר'
                  : 'המהירות גבוהה מהרגיל לקצב שבחרת. אפשר לשמור, או לבחור קצב מהיר יותר'}
              </span>
            )}
          </div>

          {error && (
            <span role="alert" style={{ fontSize: 13, color: 'var(--danger-text, #ef4444)' }}>
              {error}
            </span>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              disabled={Boolean(error) || saving || isBlockedDay}
              onClick={() => void handleSave()}
              className="btn-volt"
              style={{ flex: 1, height: 48, fontSize: 15, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, cursor: error || saving ? 'not-allowed' : 'pointer', opacity: error ? 0.55 : 1 }}
            >
              <Check size={16} />
              {editingId ? 'עדכן' : 'שמור'}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setOpen(false);
                setEditingId(null);
              }}
              className="glass"
              style={{ height: 48, padding: '0 18px', borderRadius: 999, fontFamily: 'inherit', fontSize: 15, fontWeight: 600, cursor: 'pointer' }}
            >
              ביטול
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
