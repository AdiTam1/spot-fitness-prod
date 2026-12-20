'use client';

import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { Sheet } from '@/components/ui/Sheet';
import { GlassButton } from '@/components/ui/GlassButton';

interface CalendarSheetProps {
  opened: boolean;
  onClose: () => void;
  cursor: { year: number; month: number };
  onCursorChange: (next: { year: number; month: number }) => void;
  selectedDate: string;
  todayIso: string;
  onSelectDate: (iso: string) => void;
  isDateActive: (iso: string) => boolean;
  isObservation: (iso: string) => boolean;
  isBlocked: (iso: string) => boolean;
  hasLog: (iso: string) => boolean;
  monthNames: string[];
  weekdayLetters: string[];
  olderLogsInfo?: {
    hasOlderLogs: boolean;
    olderLogsCount: number;
    cutoffDateIso: string;
  } | null;
  loadingOlderLogs?: boolean;
  onLoadOlderLogs?: () => Promise<void> | void;
  /**
   * Trainee: months before the sync window are loaded one at a time, when shown (not the whole diary). When set, it
   * replaces the "load older days" action of the calendar.
   */
  monthLoader?: {
    isMonthPending: (year: number, month: number) => boolean;
    onLoadMonth: (year: number, month: number) => void;
    state: 'loading' | 'failed' | null;
  };
  /**
   * Coach mode: pick one date, several dates or a range, then act on the selection.
   * When set, tapping a day toggles it in `selectedDates` instead of navigating,
   * every date is selectable (the active window does not apply) and the sheet stays open.
   */
  multiSelect?: {
    selectedDates: string[];
    onSelectedDatesChange: (next: string[]) => void;
    /** Rendered between the day grid and the close button (the action buttons). */
    actions?: React.ReactNode;
  };
  title?: string;
  subtitle?: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const toIso = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;

/**
 * Journal date picker as a bottom sheet.
 * Day grid (tap selects and closes, as before) + a month/year picker that opens
 * when tapping the month title, and a "back to today" action.
 */
export function CalendarSheet({
  opened,
  onClose,
  cursor,
  onCursorChange,
  selectedDate,
  todayIso,
  onSelectDate,
  isDateActive,
  isObservation,
  isBlocked,
  hasLog,
  monthNames,
  weekdayLetters,
  olderLogsInfo,
  loadingOlderLogs,
  onLoadOlderLogs,
  monthLoader,
  multiSelect,
  title = 'בחר תאריך',
  subtitle = 'ימים פעילים נקבעים ע״י המאמן',
}: CalendarSheetProps) {
  const [view, setView] = useState<'days' | 'months'>('days');
  // Multi-select only: when on, the first tap sets the range start and the second fills the range.
  const [rangeMode, setRangeMode] = useState(false);
  const [rangeAnchor, setRangeAnchor] = useState<string | null>(null);
  useEffect(() => {
    if (opened) setView('days');
    if (!opened) {
      setRangeMode(false);
      setRangeAnchor(null);
    }
  }, [opened]);

  const multi = Boolean(multiSelect);
  const selectedSet = new Set(multiSelect?.selectedDates || []);

  const handleMultiTap = (iso: string) => {
    if (!multiSelect) return;
    const current = multiSelect.selectedDates;
    if (rangeMode) {
      if (!rangeAnchor) {
        setRangeAnchor(iso);
        multiSelect.onSelectedDatesChange(Array.from(new Set([...current, iso])).sort());
        return;
      }
      const [from, to] = rangeAnchor <= iso ? [rangeAnchor, iso] : [iso, rangeAnchor];
      const next = new Set(current);
      const cursorDate = new Date(`${from}T12:00:00Z`);
      const end = new Date(`${to}T12:00:00Z`);
      // Hard cap so a mistaken tap years apart cannot produce a huge selection.
      for (let i = 0; i < 400 && cursorDate <= end; i++) {
        next.add(cursorDate.toISOString().slice(0, 10));
        cursorDate.setUTCDate(cursorDate.getUTCDate() + 1);
      }
      setRangeAnchor(null);
      multiSelect.onSelectedDatesChange(Array.from(next).sort());
      return;
    }
    multiSelect.onSelectedDatesChange(
      selectedSet.has(iso) ? current.filter((d) => d !== iso) : [...current, iso].sort()
    );
  };

  const { year, month } = cursor;
  const cursorMonthPrefix = `${year}-${pad(month + 1)}`;
  const cutoffMonthPrefix = olderLogsInfo?.cutoffDateIso?.slice(0, 7) || '';

  // the month on screen, when its days are not loaded yet
  const monthPending = Boolean(monthLoader?.isMonthPending(year, month));
  const onLoadMonth = monthLoader?.onLoadMonth;
  const monthLoadState = monthLoader?.state ?? null;
  useEffect(() => {
    if (opened && monthPending && monthLoadState !== 'failed') onLoadMonth?.(year, month);
  }, [opened, monthPending, monthLoadState, onLoadMonth, year, month]);
  useEffect(() => {
    if (
      !monthLoader &&
      opened &&
      olderLogsInfo?.hasOlderLogs &&
      !loadingOlderLogs &&
      cutoffMonthPrefix &&
      cursorMonthPrefix < cutoffMonthPrefix
    ) {
      void onLoadOlderLogs?.();
    }
  }, [
    opened,
    olderLogsInfo?.hasOlderLogs,
    loadingOlderLogs,
    cutoffMonthPrefix,
    cursorMonthPrefix,
    onLoadOlderLogs,
    monthLoader,
  ]);
  const isDays = view === 'days';

  const monthHasActiveDays = (y: number, m: number) => {
    if (multi) return true;
    // not loaded yet: it may hold logged days (they stay open), so it stays reachable
    if (monthLoader?.isMonthPending(y, m)) return true;
    const dim = new Date(y, m + 1, 0).getDate();
    for (let d = 1; d <= dim; d++) if (isDateActive(toIso(y, m, d))) return true;
    return false;
  };

  const goPrev = () => {
    if (isDays) {
      onCursorChange(month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 });
    } else {
      onCursorChange({ year: year - 1, month });
    }
  };
  const goNext = () => {
    if (isDays) {
      onCursorChange(month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 });
    } else {
      onCursorChange({ year: year + 1, month });
    }
  };

  const firstPad = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells: Array<{ iso: string; day: number } | null> = [];
  for (let i = 0; i < firstPad; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push({ iso: toIso(year, month, d), day: d });

  const todayYear = Number(todayIso.slice(0, 4));
  const years = [year - 1, year, year + 1];

  return (
    <Sheet
      opened={opened}
      onClose={onClose}
      size="auto"
      title={title}
      subtitle={subtitle}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <GlassButton label={isDays ? 'חודש קודם' : 'שנה קודמת'} onClick={goPrev}>
          <ChevronRight size={18} />
        </GlassButton>
        <button
          type="button"
          aria-expanded={!isDays}
          onClick={() => setView(isDays ? 'months' : 'days')}
          style={{
            height: 44,
            padding: '0 16px',
            borderRadius: 999,
            border: 'none',
            background: 'var(--surface-2)',
            color: 'var(--text)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontFamily: 'inherit',
            fontSize: 17,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          {isDays ? `${monthNames[month]} ${year}` : 'בחר חודש ושנה'}
          <ChevronDown
            size={16}
            style={{ transform: isDays ? 'none' : 'rotate(180deg)', transition: 'transform .2s ease' }}
          />
        </button>
        <GlassButton label={isDays ? 'חודש הבא' : 'שנה הבאה'} onClick={goNext}>
          <ChevronLeft size={18} />
        </GlassButton>
      </div>

      {monthLoader && isDays && monthPending && (
        <div
          role="status"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, fontSize: 12, fontWeight: 700, color: 'var(--text-2)' }}
        >
          {monthLoadState === 'failed' ? (
            <>
              <span>טעינת החודש נכשלה</span>
              <button
                type="button"
                onClick={() => onLoadMonth?.(year, month)}
                style={{ border: '1px solid var(--line-2)', background: 'var(--surface-2)', color: 'var(--text-2)', borderRadius: 12, padding: '4px 10px', fontSize: 12, fontWeight: 700, fontFamily: 'inherit', cursor: 'pointer' }}
              >
                נסה שוב
              </button>
            </>
          ) : (
            <span>טוען את ימי החודש...</span>
          )}
        </div>
      )}

      {!monthLoader && (olderLogsInfo?.hasOlderLogs || loadingOlderLogs) && onLoadOlderLogs && (
        <button
          type="button"
          disabled={Boolean(loadingOlderLogs)}
          onClick={() => void onLoadOlderLogs()}
          style={{
            width: '100%',
            padding: '8px 12px',
            borderRadius: 14,
            border: '1px solid var(--line-2)',
            background: 'var(--surface-2)',
            color: 'var(--text-2)',
            fontSize: 12,
            fontWeight: 700,
            fontFamily: 'inherit',
            cursor: loadingOlderLogs ? 'wait' : 'pointer',
          }}
        >
          {loadingOlderLogs
            ? 'טוען היסטוריה ישנה יותר...'
            : `מוצגים 14 הימים האחרונים · לחץ לטעינת ${olderLogsInfo?.olderLogsCount || 0} ימים קודמים`}
        </button>
      )}

      {isDays ? (
        <>
          {multiSelect && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                aria-pressed={rangeMode}
                onClick={() => {
                  setRangeMode((v) => !v);
                  setRangeAnchor(null);
                }}
                style={{
                  height: 36,
                  padding: '0 14px',
                  borderRadius: 999,
                  border: `1px solid ${rangeMode ? 'var(--sel-border)' : 'var(--line-2)'}`,
                  background: rangeMode ? 'var(--sel-bg)' : 'var(--surface-2)',
                  color: rangeMode ? 'var(--sel-text)' : 'var(--text)',
                  fontFamily: 'inherit',
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {rangeMode ? 'מצב טווח: פעיל' : 'בחירת טווח'}
              </button>
              <span style={{ fontSize: 12, color: 'var(--text-2)', flex: 1, minWidth: 120 }}>
                {rangeMode
                  ? rangeAnchor
                    ? 'בחר את תאריך הסיום של הטווח'
                    : 'בחר את תאריך ההתחלה של הטווח'
                  : 'לחץ על תאריך כדי לסמן או לבטל סימון (אפשר כמה)'}
              </span>
              {multiSelect.selectedDates.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setRangeAnchor(null);
                    multiSelect.onSelectedDatesChange([]);
                  }}
                  style={{
                    height: 36,
                    padding: '0 12px',
                    borderRadius: 999,
                    border: '1px solid var(--line-2)',
                    background: 'transparent',
                    color: 'var(--text-2)',
                    fontFamily: 'inherit',
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                >
                  נקה בחירה ({multiSelect.selectedDates.length})
                </button>
              )}
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div
              aria-hidden
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
                textAlign: 'center',
                fontSize: 12,
                color: 'var(--text-3)',
              }}
            >
              {weekdayLetters.map((l) => (
                <span key={l}>{l}</span>
              ))}
            </div>
            <div role="grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', rowGap: 4 }}>
              {cells.map((cell, i) => {
                if (!cell) return <div key={`pad-${i}`} />;
                const active = multi || isDateActive(cell.iso);
                const sel = multi ? selectedSet.has(cell.iso) : cell.iso === selectedDate;
                const today = cell.iso === todayIso;
                const obs = isObservation(cell.iso);
                const blocked = isBlocked(cell.iso);
                const logged = hasLog(cell.iso);
                return (
                  <button
                    key={cell.iso}
                    type="button"
                    disabled={!active}
                    aria-label={`${cell.day} ${monthNames[month]}${blocked ? ', חסום להזנה' : ''}${
                      obs ? ', יום תשקיף' : ''
                    }${multi && sel ? ', נבחר' : ''}`}
                    aria-pressed={sel}
                    onClick={() => {
                      if (multi) {
                        handleMultiTap(cell.iso);
                        return;
                      }
                      onSelectDate(cell.iso);
                      onClose();
                    }}
                    style={{
                      height: 46,
                      border: 'none',
                      background: 'transparent',
                      padding: 0,
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 2,
                      cursor: active ? 'pointer' : 'not-allowed',
                      fontFamily: 'inherit',
                    }}
                  >
                    <span
                      className="num-mono"
                      style={{
                        width: 38,
                        height: 38,
                        borderRadius: 999,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 15,
                        fontWeight: sel || today ? 700 : 500,
                        background: sel
                          ? blocked && !multi
                            ? 'var(--status-danger)'
                            : 'var(--accent)'
                          : 'transparent',
                        color: sel
                          ? 'var(--on-accent)'
                          : active && (!blocked || multi)
                          ? 'var(--text)'
                          : 'var(--text-3)',
                        border: `1.5px ${obs && !sel ? 'dashed' : 'solid'} ${
                          sel
                            ? 'transparent'
                            : today
                            ? 'var(--text)'
                            : obs
                            ? 'var(--macro-protein)'
                            : 'transparent'
                        }`,
                        textDecoration: blocked ? 'line-through' : 'none',
                        opacity: active ? 1 : 0.45,
                      }}
                    >
                      {cell.day}
                    </span>
                    <span
                      style={{
                        width: 4,
                        height: 4,
                        borderRadius: 9,
                        background: multi
                          ? blocked
                            ? 'var(--status-danger)'
                            : obs
                            ? 'var(--macro-protein)'
                            : 'transparent'
                          : logged && !sel
                          ? 'var(--text-2)'
                          : 'transparent',
                      }}
                    />
                  </button>
                );
              })}
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 12, color: 'var(--text-2)' }}>
            {multi ? (
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span
                  style={{ width: 14, height: 14, borderRadius: 99, background: 'var(--accent)' }}
                />
                נבחר
              </span>
            ) : (
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ width: 4, height: 4, borderRadius: 9, background: 'var(--text-2)' }} />
                יש תיעוד
              </span>
            )}
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span
                style={{ width: 14, height: 14, borderRadius: 99, border: '1.5px dashed var(--macro-protein)' }}
              />
              יום תשקיף
            </span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ textDecoration: 'line-through', color: 'var(--text-3)' }}>13</span>
              חסום להזנה
            </span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 14, height: 14, borderRadius: 99, border: '1.5px solid var(--text)' }} />
              היום
            </span>
          </div>
        </>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div role="radiogroup" aria-label="שנה" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
            {years.map((y) => {
              const on = y === year;
              return (
                <button
                  key={y}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className="num-mono"
                  onClick={() => onCursorChange({ year: y, month })}
                  style={{
                    height: 44,
                    borderRadius: 14,
                    border: 'none',
                    fontSize: 16,
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: on ? 'var(--sel-bg)' : 'var(--surface-2)',
                    color: on ? 'var(--sel-text)' : y > todayYear ? 'var(--text-3)' : 'var(--text)',
                  }}
                >
                  {y}
                </button>
              );
            })}
          </div>
          <div role="radiogroup" aria-label="חודש" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
            {monthNames.map((name, i) => {
              const on = i === month;
              const act = monthHasActiveDays(year, i);
              return (
                <button
                  key={name}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => {
                    onCursorChange({ year, month: i });
                    setView('days');
                  }}
                  style={{
                    height: 56,
                    borderRadius: 18,
                    fontFamily: 'inherit',
                    fontSize: 15,
                    fontWeight: on ? 700 : 500,
                    cursor: 'pointer',
                    background: on ? 'var(--sel-bg)' : 'transparent',
                    color: on ? 'var(--sel-text)' : act ? 'var(--text)' : 'var(--text-3)',
                    border: `1px solid ${on ? 'var(--sel-border)' : act ? 'var(--line-2)' : 'var(--line)'}`,
                  }}
                >
                  {name}
                </button>
              );
            })}
          </div>
          <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
            חודשים מעומעמים נמצאים מחוץ לחלון הפעיל שהגדיר המאמן
          </span>
        </div>
      )}

      {multiSelect?.actions}

      <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
        {!multi && (
        <button
          type="button"
          className="glass"
          onClick={() => {
            const [ty, tm] = todayIso.split('-').map(Number);
            onCursorChange({ year: ty, month: tm - 1 });
            onSelectDate(todayIso);
            onClose();
          }}
          style={{
            height: 54,
            padding: '0 18px',
            borderRadius: 999,
            fontFamily: 'inherit',
            fontSize: 15,
            fontWeight: 600,
            cursor: 'pointer',
            flex: 'none',
          }}
        >
          חזור להיום
        </button>
        )}
        <button
          type="button"
          className="btn-volt"
          onClick={onClose}
          style={{ flex: 1, height: 54, fontSize: 16, cursor: 'pointer', fontFamily: 'inherit' }}
        >
          סגור
        </button>
      </div>
    </Sheet>
  );
}
