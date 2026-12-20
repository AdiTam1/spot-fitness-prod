'use client';

import React, { useMemo, useRef, useState } from 'react';

export interface WeightPoint {
  date: string;
  weight: number;
}

interface WeightChartProps {
  history: WeightPoint[];
  target?: number;
  todayIso: string;
  selectedDate: string;
  /** Called when the user taps "go to this day" for an ISO-dated point. */
  onSelectDate?: (iso: string) => void;
  /** Days the trainee may open; a point on any other day offers no jump. */
  canSelectDate?: (iso: string) => boolean;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const W = 320;
const H = 130;
const PAD_X = 10;
const PAD_TOP = 12;
const PAD_BOTTOM = 14;

type RangeKey = '7' | '30' | '90' | 'all';
const RANGES: { key: RangeKey; label: string; days: number | null }[] = [
  { key: '7', label: '7 ימים', days: 7 },
  { key: '30', label: '30 יום', days: 30 },
  { key: '90', label: '90 יום', days: 90 },
  { key: 'all', label: 'הכל', days: null },
];

const shortDate = (d: string) => (ISO_RE.test(d) ? `${Number(d.slice(8, 10))}.${Number(d.slice(5, 7))}` : d);
const round1 = (n: number) => Math.round(n * 10) / 10;

function addDays(iso: string, delta: number) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/**
 * Interactive weight chart: range chips, hover / touch scrubbing with a readout
 * (value, date, change vs the previous weigh-in) and a "go to this day" action.
 * One point per date (the latest weigh-in of that date wins).
 */
export function WeightChart({ history, target, todayIso, selectedDate, onSelectDate, canSelectDate }: WeightChartProps) {
  const [range, setRange] = useState<RangeKey>('all');
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  // Undated entries ("התחלה" etc.) first, then one point per ISO date in order.
  const all = useMemo(() => {
    const undated = history.filter((h) => !ISO_RE.test(h.date));
    const byDate = new Map<string, number>();
    for (const h of history) if (ISO_RE.test(h.date)) byDate.set(h.date, h.weight);
    const dated = Array.from(byDate.entries())
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([date, weight]) => ({ date, weight }));
    return [...undated, ...dated];
  }, [history]);

  const points = useMemo(() => {
    const days = RANGES.find((r) => r.key === range)?.days;
    if (!days) return all;
    const from = addDays(todayIso, -(days - 1));
    const filtered = all.filter((p) => ISO_RE.test(p.date) && p.date >= from);
    return filtered.length >= 2 ? filtered : all.slice(-Math.max(2, filtered.length));
  }, [all, range, todayIso]);

  if (points.length < 2) return null;

  const vals = points.map((p) => p.weight);
  const withTarget = target ? [...vals, target] : vals;
  const lo = Math.min(...withTarget) - 0.5;
  const hi = Math.max(...withTarget) + 0.5;
  const x = (i: number) => PAD_X + (i / (points.length - 1)) * (W - PAD_X * 2);
  const y = (v: number) => PAD_TOP + (1 - (v - lo) / (hi - lo || 1)) * (H - PAD_TOP - PAD_BOTTOM);
  const line = points.map((p, i) => `${x(i).toFixed(1)},${y(p.weight).toFixed(1)}`).join(' ');
  const selectedIdx = points.findIndex((p) => p.date === selectedDate);
  const shownIdx = activeIdx ?? (selectedIdx >= 0 ? selectedIdx : points.length - 1);
  const shown = points[Math.min(shownIdx, points.length - 1)];
  const prev = shownIdx > 0 ? points[shownIdx - 1] : null;
  const change = prev ? round1(shown.weight - prev.weight) : null;

  const pick = (clientX: number) => {
    const el = svgRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vx = ((clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestDist = Infinity;
    points.forEach((_, i) => {
      const d = Math.abs(x(i) - vx);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    setActiveIdx(best);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, margin: '12px 0' }}>
      <div role="radiogroup" aria-label="טווח הגרף" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {RANGES.map((r) => {
          const on = r.key === range;
          return (
            <button
              key={r.key}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => {
                setRange(r.key);
                setActiveIdx(null);
              }}
              style={{
                height: 30,
                padding: '0 12px',
                borderRadius: 999,
                border: `1px solid ${on ? 'var(--sel-border)' : 'var(--line-2)'}`,
                background: on ? 'var(--sel-bg)' : 'transparent',
                color: on ? 'var(--sel-text)' : 'var(--text-2)',
                fontFamily: 'inherit',
                fontSize: 12,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {r.label}
            </button>
          );
        })}
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        role="img"
        aria-label={`גרף משקל: ${shortDate(shown.date)} · ${shown.weight} ק״ג`}
        onPointerDown={(e) => pick(e.clientX)}
        onPointerMove={(e) => {
          if (e.pointerType === 'mouse' || e.buttons) pick(e.clientX);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setActiveIdx(null);
        }}
        style={{ display: 'block', direction: 'ltr', touchAction: 'pan-y', cursor: 'crosshair', overflow: 'visible' }}
      >
        <defs>
          <linearGradient id="wchart-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.26" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g style={{ color: 'var(--text)' }}>
          <polygon points={`${x(0)},${H - PAD_BOTTOM} ${line} ${x(points.length - 1)},${H - PAD_BOTTOM}`} fill="url(#wchart-fill)" />
          <polyline points={line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        </g>
        {Boolean(target) && (
          <>
            <line x1={PAD_X} x2={W - PAD_X} y1={y(target as number)} y2={y(target as number)} stroke="var(--accent)" strokeWidth="1.2" strokeDasharray="4 4" />
            <text x={W - PAD_X} y={y(target as number) - 3} textAnchor="end" fontSize="8.5" fill="var(--accent)">
              יעד {target}
            </text>
          </>
        )}
        <text x={PAD_X} y={H - 2} fontSize="8.5" fill="var(--text-3)">
          {shortDate(points[0].date)}
        </text>
        <text x={W - PAD_X} y={H - 2} textAnchor="end" fontSize="8.5" fill="var(--text-3)">
          {shortDate(points[points.length - 1].date)}
        </text>
        {activeIdx !== null && (
          <line x1={x(shownIdx)} x2={x(shownIdx)} y1={PAD_TOP - 6} y2={H - PAD_BOTTOM} stroke="var(--text-3)" strokeWidth="1" strokeDasharray="2 3" />
        )}
        {points.map((p, i) => (
          <circle
            key={`${p.date}-${i}`}
            cx={x(i)}
            cy={y(p.weight)}
            r={i === shownIdx ? 5 : points.length > 24 ? 0 : 2.6}
            fill={i === shownIdx ? 'var(--accent)' : 'var(--text)'}
            stroke={i === selectedIdx ? 'var(--text)' : 'none'}
            strokeWidth="1.5"
          />
        ))}
      </svg>

      <div
        role="status"
        aria-live="polite"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', fontSize: 13 }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
          <bdi dir="ltr" className="num-mono ltr-num" style={{ fontSize: 20, fontWeight: 700 }}>
            {shown.weight}
          </bdi>
          <span style={{ color: 'var(--text-2)' }}>ק״ג · {shortDate(shown.date)}</span>
          {change !== null && change !== 0 && (
            <span style={{ fontWeight: 700, color: 'var(--text-2)' }}>
              <bdi dir="ltr" className="ltr-num">
                {change > 0 ? '▲ +' : '▼ −'}
                {Math.abs(change)}
              </bdi>{' '}
              מהשקילה הקודמת
            </span>
          )}
        </span>
        {onSelectDate && (() => {
          // "Back to today" when the user is on another day (or the point is today); otherwise jump to the point's day.
          const backToToday =
            selectedDate !== todayIso && (shown.date === selectedDate || shown.date === todayIso);
          const jumpToPoint =
            !backToToday &&
            ISO_RE.test(shown.date) &&
            shown.date !== selectedDate &&
            (canSelectDate ? canSelectDate(shown.date) : true);
          if (!backToToday && !jumpToPoint) return null;
          return (
            <button
              type="button"
              onClick={() => {
                onSelectDate(backToToday ? todayIso : shown.date);
                setActiveIdx(null);
              }}
              className="btn-surface"
              style={{ height: 32, padding: '0 12px', fontSize: 12.5, cursor: 'pointer' }}
            >
              {backToToday ? 'חזור להיום' : 'עבור ליום זה'}
            </button>
          );
        })()}
      </div>
      {activeIdx === null && (
        <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>גע בגרף או גרור עליו כדי לראות כל שקילה</span>
      )}
    </div>
  );
}
