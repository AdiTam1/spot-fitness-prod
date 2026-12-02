'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Footprints } from 'lucide-react';
import type { DailyLog } from '@/types/nutrition';
import { HEBREW_WEEKDAY_LETTERS } from '@/lib/dateUtils';
import { formatCardioSession, formatKm } from '@/lib/cardio';
import {
  MONTH_DAYS,
  WEEK_DAYS,
  earliestLogDate,
  maxPeriodOffset,
  mergeStepsDays,
  needsOlderDays,
  stepsAxis,
  summarizeSteps,
  windowDates,
  type StepsChartDay,
} from '@/lib/stepsHistory';
import { loadStepsHistory } from '@/lib/stepsHistoryClient';

interface StepsHistoryChartProps {
  logs: Record<string, DailyLog | undefined>;
  todayIso: string;
  selectedDate: string;
  dailyTarget: number;
  /** True when the server holds logs older than the locally loaded window (olderLogsInfo.hasOlderLogs). */
  hasOlderData: boolean;
  /** The server's window cutoff (olderLogsInfo.cutoffDateIso): days on/after it are held locally. */
  cutoffDateIso?: string;
  /** Whose data this is (always set): keys the in-memory cache so users never share a cached history. */
  cacheKey: string;
  /** Coach/admin previews only: the trainee to fetch older days for. */
  traineeId?: string;
  /** Whether jumping to this day is cheap (already loaded); hides the button otherwise. */
  canSelectDate?: (iso: string) => boolean;
  onSelectDate?: (iso: string) => void;
}

type RangeKey = 'week' | 'month';
const RANGES: { key: RangeKey; label: string; days: number }[] = [
  { key: 'week', label: 'שבוע', days: WEEK_DAYS },
  { key: 'month', label: 'חודש', days: MONTH_DAYS },
];

const W = 320;
const H = 172;
const PAD_L = 30;
const PAD_R = 6;
const PAD_T = 14;
const PLOT_BOTTOM = 112;
const MARKER_Y = 122;
const LABEL_Y = 144;

const fmtInt = (n: number) => n.toLocaleString('en-US');
const dm = (iso: string) => `${Number(iso.slice(8, 10))}.${Number(iso.slice(5, 7))}`;
const letterOf = (iso: string) => HEBREW_WEEKDAY_LETTERS[new Date(`${iso}T12:00:00Z`).getUTCDay()] ?? '';
const tickLabel = (v: number) => (v >= 1000 ? `${v / 1000}k` : String(v));

/**
 * Interactive steps chart: one bar per day (green accent when the daily goal was reached), the goal
 * as a dashed line, and a marker + column tint on days with a documented walk/run. Week / month
 * ranges with previous/next period; touch, mouse and keyboard scrubbing with a readout of the day.
 * Days older than the local window are fetched once from the compact /api/steps/history endpoint.
 */
export function StepsHistoryChart({
  logs,
  todayIso,
  selectedDate,
  dailyTarget,
  hasOlderData,
  cutoffDateIso,
  cacheKey,
  traineeId,
  canSelectDate,
  onSelectDate,
}: StepsHistoryChartProps) {
  const [range, setRange] = useState<RangeKey>('week');
  const [offset, setOffset] = useState(0);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [remote, setRemote] = useState<Map<string, StepsChartDay> | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [retryTick, setRetryTick] = useState(0);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const requestedRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const rangeDays = RANGES.find((r) => r.key === range)!.days;
  const maxOffset = maxPeriodOffset(rangeDays);
  const win = useMemo(() => windowDates(todayIso, rangeDays, offset), [todayIso, rangeDays, offset]);
  const localMin = useMemo(() => earliestLogDate(logs), [logs]);
  const needsRemote = needsOlderDays(win.from, hasOlderData, cutoffDateIso, localMin);

  // Fetch older days only when the visible window reaches past the local logs; once per mount (+ retry).
  useEffect(() => {
    if (!needsRemote || remote || requestedRef.current) return;
    requestedRef.current = true;
    setStatus('loading');
    loadStepsHistory(traineeId, { cacheKey, force: retryTick > 0 })
      .then((m) => {
        if (!mountedRef.current) return;
        setRemote(m);
        setStatus('idle');
      })
      .catch(() => {
        if (mountedRef.current) setStatus('error');
      });
  }, [needsRemote, remote, traineeId, cacheKey, retryTick]);

  const days = useMemo(
    () => mergeStepsDays(win.dates, logs, remote, hasOlderData ? cutoffDateIso : undefined),
    [win.dates, logs, remote, hasOlderData, cutoffDateIso]
  );
  // Older days are still loading: don't present "no data" / zero totals for them yet.
  const loadingOlder = needsRemote && !remote && status !== 'error';
  const summary = useMemo(() => summarizeSteps(days, dailyTarget), [days, dailyTarget]);

  const dataMax = Math.max(0, ...days.map((d) => d.steps ?? 0));
  const axis = stepsAxis(Math.max(dataMax, dailyTarget > 0 ? dailyTarget * 1.1 : 0));
  const plotH = PLOT_BOTTOM - PAD_T;
  const plotW = W - PAD_L - PAD_R;
  const n = days.length;
  const slot = plotW / n;
  const barW = Math.max(3, slot * (n <= 7 ? 0.56 : 0.62));
  const yOf = (v: number) => PLOT_BOTTOM - (v / axis.max) * plotH;
  const cx = (i: number) => PAD_L + slot * i + slot / 2;

  const selectedIdx = days.findIndex((d) => d.date === selectedDate);
  const shownIdx = Math.min(n - 1, activeIdx ?? (selectedIdx >= 0 ? selectedIdx : n - 1));
  const shown = days[shownIdx];
  const pct = shown.steps !== null && dailyTarget > 0 ? Math.round((shown.steps / dailyTarget) * 100) : null;

  const pick = (clientX: number) => {
    const el = svgRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vx = ((clientX - rect.left) / rect.width) * W;
    setActiveIdx(Math.max(0, Math.min(n - 1, Math.floor((vx - PAD_L) / slot))));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (step) {
      e.preventDefault();
      setActiveIdx(Math.max(0, Math.min(n - 1, shownIdx + step)));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setActiveIdx(e.key === 'Home' ? 0 : n - 1);
    }
  };
  const changeRange = (key: RangeKey) => {
    setRange(key);
    setOffset(0);
    setActiveIdx(null);
  };
  const shiftPeriod = (delta: number) => {
    setOffset((o) => Math.max(0, Math.min(maxOffset, o + delta)));
    setActiveIdx(null);
  };

  const chip = (on: boolean): React.CSSProperties => ({
    height: 36,
    padding: '0 14px',
    borderRadius: 999,
    border: `1px solid ${on ? 'var(--sel-border)' : 'var(--line-2)'}`,
    background: on ? 'var(--sel-bg)' : 'transparent',
    color: on ? 'var(--sel-text)' : 'var(--text-2)',
    fontFamily: 'inherit',
    fontSize: 12,
    fontWeight: 700,
    cursor: 'pointer',
  });
  const navBtn = (disabled: boolean): React.CSSProperties => ({
    width: 36,
    height: 36,
    borderRadius: 999,
    border: '1px solid var(--line-2)',
    background: 'transparent',
    color: 'var(--text)',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.35 : 1,
  });

  const empty = summary.daysWithSteps === 0 && summary.cardioDays === 0;
  const jumpAllowed =
    Boolean(onSelectDate) && shown.date !== selectedDate && (canSelectDate ? canSelectDate(shown.date) : true);
  const showInsight =
    summary.cardioDays > 0 && summary.avgOnCardioDays !== null && summary.avgOnOtherDays !== null;

  return (
    <section
      aria-label="גרף צעדים"
      style={{
        background: 'var(--card)',
        border: '1px solid var(--line)',
        borderRadius: 24,
        padding: '14px 16px 16px',
        boxShadow: 'var(--card-shadow)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 700 }}>
          <Footprints size={16} aria-hidden="true" />
          צעדים והליכה
        </span>
        <div role="radiogroup" aria-label="טווח הגרף" style={{ display: 'flex', gap: 6 }}>
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              role="radio"
              aria-checked={r.key === range}
              onClick={() => changeRange(r.key)}
              style={chip(r.key === range)}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {/* Period navigation: the chart is chronological left-to-right, so "earlier" is on the left. */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', direction: 'ltr' }}>
        <button
          type="button"
          aria-label="התקופה הקודמת"
          disabled={offset >= maxOffset}
          onClick={() => shiftPeriod(1)}
          style={navBtn(offset >= maxOffset)}
        >
          <ChevronLeft size={16} />
        </button>
        <span style={{ fontSize: 13, color: 'var(--text-2)', fontWeight: 600 }}>
          <bdi dir="ltr" className="num-mono ltr-num">
            {dm(win.from)} – {dm(win.to)}
          </bdi>
          {offset === 0 && <span style={{ marginInlineStart: 6 }}>· עד היום</span>}
        </span>
        <button
          type="button"
          aria-label="התקופה הבאה"
          disabled={offset <= 0}
          onClick={() => shiftPeriod(-1)}
          style={navBtn(offset <= 0)}
        >
          <ChevronRight size={16} />
        </button>
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        tabIndex={0}
        role="group"
        aria-roledescription="גרף"
        aria-label="גרף צעדים לפי יום. חיצים ימינה ושמאלה מעבירים בין ימים, והיום הנבחר מוצג מתחת לגרף"
        aria-describedby="steps-chart-readout"
        onPointerDown={(e) => pick(e.clientX)}
        onPointerMove={(e) => {
          if (e.pointerType === 'mouse' || e.buttons) pick(e.clientX);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setActiveIdx(null);
        }}
        onKeyDown={onKeyDown}
        data-testid="steps-chart"
        style={{ display: 'block', direction: 'ltr', touchAction: 'pan-y', cursor: 'crosshair', overflow: 'visible', outline: 'none' }}
      >
        {axis.ticks.map((t) => (
          <g key={t}>
            <line x1={PAD_L} x2={W - PAD_R} y1={yOf(t)} y2={yOf(t)} stroke="var(--line)" strokeWidth="1" />
            <text x={PAD_L - 4} y={yOf(t) + 3} textAnchor="end" fontSize="8" fill="var(--text-3)">
              {tickLabel(t)}
            </text>
          </g>
        ))}

        {/* Documented walk/run days: tinted column + marker under the axis */}
        {days.map((d, i) =>
          d.sessions.length > 0 ? (
            <g key={`w-${d.date}`} data-walk-day={d.date}>
              <rect
                x={PAD_L + slot * i + 0.5}
                y={PAD_T - 4}
                width={slot - 1}
                height={PLOT_BOTTOM - PAD_T + 4}
                rx={3}
                fill="var(--ok-text)"
                opacity={0.12}
              />
              <circle cx={cx(i)} cy={MARKER_Y} r={n <= 7 ? 4 : 2.8} fill="var(--ok-text)" />
            </g>
          ) : null
        )}

        {days.map((d, i) => {
          const reached = d.steps !== null && dailyTarget > 0 && d.steps >= dailyTarget;
          if (d.steps === null) {
            return <circle key={d.date} cx={cx(i)} cy={PLOT_BOTTOM - 1} r={1.2} fill="var(--text-3)" opacity={0.5} />;
          }
          const h = d.steps > 0 ? Math.max(2, PLOT_BOTTOM - yOf(d.steps)) : 1;
          return (
            <g key={d.date} data-bar={d.date} data-reached={reached ? '1' : '0'}>
              <rect
                x={cx(i) - barW / 2}
                y={PLOT_BOTTOM - h}
                width={barW}
                height={h}
                rx={Math.min(3, barW / 2)}
                fill={reached ? 'var(--accent)' : 'var(--text-3)'}
                opacity={i === shownIdx || activeIdx === null ? 1 : 0.55}
                stroke={i === shownIdx ? 'var(--text)' : 'none'}
                strokeWidth="1.5"
              />
              {n <= 7 && (
                <text x={cx(i)} y={PLOT_BOTTOM - h - 3} textAnchor="middle" fontSize="7.5" fill="var(--text-2)">
                  {fmtInt(d.steps)}
                </text>
              )}
            </g>
          );
        })}

        {dailyTarget > 0 && (
          <>
            <line x1={PAD_L} x2={W - PAD_R} y1={yOf(dailyTarget)} y2={yOf(dailyTarget)} stroke="var(--accent)" strokeWidth="1.2" strokeDasharray="4 4" />
            <text x={W - PAD_R} y={yOf(dailyTarget) - 3} textAnchor="end" fontSize="8" fill="var(--accent)">
              יעד {fmtInt(dailyTarget)}
            </text>
          </>
        )}

        {days.map((d, i) => {
          if (n <= 7) {
            return (
              <g key={`l-${d.date}`}>
                <text x={cx(i)} y={LABEL_Y} textAnchor="middle" fontSize="9" fontWeight={i === shownIdx ? 700 : 400} fill="var(--text-2)">
                  {letterOf(d.date)}
                </text>
                <text x={cx(i)} y={LABEL_Y + 11} textAnchor="middle" fontSize="7.5" fill="var(--text-3)">
                  {dm(d.date)}
                </text>
              </g>
            );
          }
          return i % 5 === 0 || i === n - 1 ? (
            <text key={`l-${d.date}`} x={cx(i)} y={LABEL_Y} textAnchor="middle" fontSize="8" fill="var(--text-3)">
              {dm(d.date)}
            </text>
          ) : null;
        })}
      </svg>

      {/* Legend */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 11.5, color: 'var(--text-2)' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <i style={{ width: 10, height: 10, borderRadius: 3, background: 'var(--accent)', display: 'inline-block' }} />
          הגעה ליעד
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <i style={{ width: 10, height: 10, borderRadius: 3, background: 'var(--text-3)', display: 'inline-block' }} />
          מתחת ליעד
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <i style={{ width: 10, height: 10, borderRadius: 999, background: 'var(--ok-text)', display: 'inline-block' }} />
          הליכה / ריצה מתועדת
        </span>
      </div>

      {loadingOlder && (
        <span role="status" style={{ fontSize: 12, color: 'var(--text-2)' }}>
          טוען נתונים ישנים…
        </span>
      )}
      {status === 'error' && needsRemote && (
        <span role="alert" style={{ fontSize: 12.5, color: 'var(--danger-text, #ef4444)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          לא ניתן לטעון נתונים ישנים כרגע.
          <button
            type="button"
            className="btn-surface"
            onClick={() => {
              requestedRef.current = false;
              setStatus('idle');
              setRetryTick((t) => t + 1);
            }}
            style={{ height: 36, padding: '0 14px', fontSize: 12, cursor: 'pointer' }}
          >
            נסה שוב
          </button>
        </span>
      )}

      {/* Readout of the shown day */}
      <div
        role="status"
        aria-live="polite"
        id="steps-chart-readout"
        data-testid="steps-readout"
        style={{ background: 'var(--surface-2)', borderRadius: 16, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, color: 'var(--text-2)', fontWeight: 600 }}>
            יום {letterOf(shown.date)} ·{' '}
            <bdi dir="ltr" className="num-mono ltr-num">
              {dm(shown.date)}
            </bdi>
          </span>
          {shown.steps === null ? (
            <span style={{ fontSize: 13, color: 'var(--text-3)' }}>אין נתוני צעדים</span>
          ) : (
            <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6 }}>
              <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 20, fontWeight: 700 }}>
                {fmtInt(shown.steps)}
              </bdi>
              <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                צעדים
                {pct !== null && (
                  <>
                    {' · '}
                    <bdi dir="ltr" className="ltr-num">{pct}%</bdi> מהיעד
                  </>
                )}
              </span>
            </span>
          )}
        </div>
        {shown.sessions.length > 0 ? (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
            {shown.sessions.map((s) => (
              <li key={s.id} style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                <i
                  aria-hidden="true"
                  style={{ width: 8, height: 8, borderRadius: 999, background: 'var(--ok-text)', display: 'inline-block', flex: 'none' }}
                />
                {formatCardioSession(s)}
              </li>
            ))}
          </ul>
        ) : (
          <span style={{ fontSize: 12, color: 'var(--text-3)' }}>לא תועדה הליכה / ריצה ביום זה</span>
        )}
        {jumpAllowed && (
          <button
            type="button"
            className="btn-surface"
            onClick={() => {
              onSelectDate?.(shown.date);
              setActiveIdx(null);
            }}
            style={{ alignSelf: 'flex-start', height: 36, padding: '0 14px', fontSize: 12.5, cursor: 'pointer' }}
          >
            עבור ליום זה
          </button>
        )}
      </div>

      {/* Period summary */}
      {loadingOlder ? null : empty ? (
        <span style={{ fontSize: 12.5, color: 'var(--text-3)' }}>אין עדיין נתוני צעדים או הליכות בתקופה זו.</span>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 }}>
            {[
              { k: 'avg', label: 'ממוצע יומי', value: summary.daysWithSteps ? fmtInt(summary.avgSteps) : '—' },
              { k: 'goal', label: 'ימים ביעד', value: `${summary.daysReachedTarget}/${summary.daysWithSteps}` },
              { k: 'walk', label: 'ימי הליכה / ריצה', value: String(summary.cardioDays) },
            ].map((c) => (
              <div key={c.k} data-stat={c.k} style={{ background: 'var(--surface-2)', borderRadius: 14, padding: '8px 6px', textAlign: 'center' }}>
                <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 16, fontWeight: 700, display: 'block' }}>
                  {c.value}
                </bdi>
                <span style={{ fontSize: 11, color: 'var(--text-2)' }}>{c.label}</span>
              </div>
            ))}
          </div>
          {summary.cardioDays > 0 && (
            <span data-testid="steps-cardio-summary" style={{ fontSize: 12.5, color: 'var(--text-2)' }}>
              הליכה / ריצה מתועדת:{' '}
              <bdi dir="ltr" className="num-mono ltr-num">{summary.cardioMinutes}</bdi> דק׳
              {summary.cardioKm > 0 && (
                <>
                  {' · '}
                  <bdi dir="ltr" className="num-mono ltr-num">{formatKm(summary.cardioKm)}</bdi> ק״מ
                </>
              )}
            </span>
          )}
          {showInsight && (
            <span data-testid="steps-insight" style={{ fontSize: 12.5, color: 'var(--text-2)' }}>
              בימים עם הליכה מתועדת ממוצע הצעדים{' '}
              <bdi dir="ltr" className="num-mono ltr-num" style={{ fontWeight: 700 }}>
                {fmtInt(summary.avgOnCardioDays as number)}
              </bdi>
              , לעומת{' '}
              <bdi dir="ltr" className="num-mono ltr-num" style={{ fontWeight: 700 }}>
                {fmtInt(summary.avgOnOtherDays as number)}
              </bdi>{' '}
              בשאר הימים.
            </span>
          )}
        </div>
      )}
    </section>
  );
}
