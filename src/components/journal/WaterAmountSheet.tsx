'use client';

import React, { useEffect, useState } from 'react';
import { Droplets, Minus } from 'lucide-react';
import { Sheet } from '@/components/ui/Sheet';
import { sanitizeIntegerInput } from '@/lib/numericInput';

export const WATER_CUP_ML = 250;
export const WATER_PRESETS_ML = [100, 200, 250, 330, 500, 750, 1000];
const MAX_SINGLE_ML = 5000;

/** Cups are stored with 2 decimals; amounts are rounded to 10 ml so ml <-> cups is exact. */
export const mlToCups = (ml: number) => Math.round((ml / WATER_CUP_ML) * 100) / 100;
export const cupsToMl = (cups: number) => Math.round(cups * WATER_CUP_ML);

interface WaterAmountSheetProps {
  opened: boolean;
  onClose: () => void;
  currentMl: number;
  goalMl: number;
  /** 'add' (default) adds to the day's total, 'subtract' removes from it (never below 0). */
  mode?: 'add' | 'subtract';
  /** Applies this many ml to the day's total (added or subtracted per `mode`). */
  onAddMl: (ml: number) => void | Promise<void>;
}

/** Long-press on the "add water" button: built-in amounts or a free ml input. */
export function WaterAmountSheet({ opened, onClose, currentMl, goalMl, mode = 'add', onAddMl }: WaterAmountSheetProps) {
  const subtract = mode === 'subtract';
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (opened) setInput('');
  }, [opened]);

  const parsed = Math.round((Number(input) || 0) / 10) * 10;
  const maxMl = subtract ? Math.min(MAX_SINGLE_ML, currentMl) : MAX_SINGLE_ML;
  const inputValid = parsed >= 10 && parsed <= maxMl;

  const add = async (ml: number) => {
    if (busy || ml < 10 || ml > maxMl) return;
    setBusy(true);
    try {
      await onAddMl(ml);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      opened={opened}
      onClose={onClose}
      size="auto"
      title={subtract ? 'כמה להוריד?' : 'כמה שתית?'}
      subtitle={`עד עכשיו היום: ${currentMl.toLocaleString()} מ״ל · יעד ${goalMl.toLocaleString()} מ״ל`}
    >
      <div role="group" aria-label="כמויות מובנות" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
        {WATER_PRESETS_ML.map((ml) => (
          <button
            key={ml}
            type="button"
            disabled={busy || ml > maxMl}
            onClick={() => void add(ml)}
            className="btn-surface"
            style={{ height: 54, fontSize: 16, fontWeight: 700, cursor: busy ? 'wait' : 'pointer', fontFamily: 'inherit', opacity: ml > maxMl ? 0.4 : 1 }}
          >
            <bdi dir="ltr" className="num-mono ltr-num">{ml >= 1000 ? `${ml / 1000} ל׳` : `${ml} מ״ל`}</bdi>
          </button>
        ))}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (inputValid) void add(parsed);
        }}
        style={{ display: 'flex', gap: 8, alignItems: 'center' }}
      >
        <input
          type="text"
          inputMode="numeric"
          aria-label="כמות במיליליטר"
          placeholder="כמות במ״ל"
          value={input}
          onChange={(e) => setInput(sanitizeIntegerInput(e.target.value))}
          dir="ltr"
          className="num-mono"
          style={{
            flex: 1,
            minWidth: 0,
            height: 54,
            borderRadius: 999,
            border: '1px solid var(--line-2)',
            background: 'transparent',
            color: 'var(--text)',
            fontSize: 18,
            fontWeight: 600,
            padding: '0 18px',
            outline: 'none',
            fontFamily: 'inherit',
          }}
        />
        <button
          type="submit"
          disabled={!inputValid || busy}
          className="btn-volt"
          style={{
            height: 54,
            padding: '0 22px',
            fontSize: 16,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            flex: 'none',
            cursor: inputValid && !busy ? 'pointer' : 'not-allowed',
            opacity: inputValid ? 1 : 0.5,
          }}
        >
          {subtract ? <Minus size={16} /> : <Droplets size={16} />}
          <span>{inputValid ? `${subtract ? 'הורד' : 'הוסף'} ${parsed} מ״ל` : subtract ? 'הורד' : 'הוסף'}</span>
        </button>
      </form>
      <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
        {subtract
          ? 'הכמות יורדת ממה שתועד היום ומעוגלת ל-10 מ״ל. אי אפשר לרדת מתחת ל-0.'
          : `הכמות מתווספת למה ששתית היום ומעוגלת ל-10 מ״ל. עד ${MAX_SINGLE_ML.toLocaleString()} מ״ל בכל הוספה.`}
      </span>
    </Sheet>
  );
}
