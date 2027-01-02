'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { SegmentedPill } from './ui/SegmentedPill';
import { estimatePortionGrams, FILL_LEVELS } from '@/lib/servingToolPortion';
import type { TraineeServingTool } from '@/types/nutrition';

/**
 * The manual food sheet with a serving tool picked: how full is it? The weight = volume x fullness x the food's density
 * (AI estimate, cached). Mount with a key of food + tool. Without a density nothing is filled in: the user types grams.
 */
export function ServingToolPortion({
  tool,
  foodName,
  onEstimate,
}: {
  tool: TraineeServingTool;
  foodName: string;
  onEstimate: (grams: number, unitLabel: string) => void;
}) {
  const [fill, setFill] = useState<number | null>(null);
  const [density, setDensity] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const onEstimateRef = useRef(onEstimate);
  onEstimateRef.current = onEstimate;

  useEffect(() => {
    const ctrl = new AbortController();
    setError(null);
    fetch('/api/food/density', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({ name: foodName }),
    })
      .then((r) => r.json())
      .then((j: { status?: string; gramsPerMl?: number; message?: string }) => {
        if (ctrl.signal.aborted) return;
        if (j.status === 'ok' && j.gramsPerMl) setDensity(j.gramsPerMl);
        else setError(j.message || 'לא ניתן להעריך את המשקל כרגע.');
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setError('אין חיבור לשרת.');
      });
    return () => ctrl.abort();
  }, [foodName, attempt]);

  const volume = Number(tool.volumeMl) || 0;
  const grams = fill !== null && density !== null ? estimatePortionGrams(volume, fill, density) : null;
  useEffect(() => {
    if (grams === null || fill === null) return;
    const level = FILL_LEVELS.find((l) => l.value === fill)!.label;
    onEstimateRef.current(grams, `${tool.name}, ${level} (${grams} גרם)`);
  }, [grams, fill, tool.name]);

  return (
    <div style={{ marginTop: 8, padding: 10, borderRadius: 12, background: 'var(--bg-surface-2)', border: '1px solid var(--line-2)', display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontSize: 12.5, fontWeight: 700 }}>כמה {tool.name} מלא?</span>
      <SegmentedPill<string>
        ariaLabel="כמה הכלי מלא"
        size="sm"
        value={fill === null ? '' : String(fill)}
        onChange={(v) => setFill(Number(v))}
        options={FILL_LEVELS.map((l) => ({ value: String(l.value), label: l.value === 0.75 ? '¾' : l.value === 1 ? 'מלא' : l.label }))}
      />
      <span role="status" style={{ fontSize: 12, lineHeight: 1.45, color: 'var(--text-2)' }}>
        {error ? (
          <>
            {error} הזן את המשקל בגרמים למטה, או{' '}
            <button type="button" onClick={() => setAttempt((n) => n + 1)} style={{ background: 'none', border: 0, padding: 0, font: 'inherit', fontWeight: 700, color: 'var(--text)', textDecoration: 'underline', cursor: 'pointer' }}>
              נסה שוב
            </button>
            .
          </>
        ) : grams !== null ? (
          `כ-${grams} גרם. הערכת AI לפי נפח הכלי וסוג המאכל; אם שקלת, תקן למטה.`
        ) : fill !== null ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Loader2 size={12} className="spot-spinner" /> ה-AI מעריך את המשקל...
          </span>
        ) : (
          'בחר כמה הכלי מלא, והמשקל יחושב לפי המאכל.'
        )}
      </span>
    </div>
  );
}
