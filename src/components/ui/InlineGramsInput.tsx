'use client';

import { useEffect, useRef, useState } from 'react';
import { parseOptionalDecimal, sanitizeDecimalInput } from '../../lib/numericInput';

type Props = {
  value: number;
  ariaLabel: string;
  /** Called with a positive number while typing (live) and on blur. */
  onCommit: (grams: number) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  unit?: string;
};

const VISUAL = 13.5;
const fmt = (n: number) => (n % 1 === 0 ? String(Math.round(n)) : String(n));

/**
 * A transparent number field that looks like the plain "620 ג׳" label inside the stepper pill but
 * becomes editable on tap. Hebrew RTL reading order: number first, unit after it.
 */
export default function InlineGramsInput({ value, ariaLabel, onCommit, onFocus, onBlur, unit = 'ג׳' }: Props) {
  const [text, setText] = useState(fmt(value));
  const focused = useRef(false);

  useEffect(() => {
    if (!focused.current) setText(fmt(value));
  }, [value]);

  const chars = Math.max(2, text.length);

  return (
    <span
      dir="rtl"
      data-no-swipe="true"
      style={{
        minWidth: 52,
        display: 'inline-flex',
        alignItems: 'baseline',
        justifyContent: 'center',
        gap: 3,
        fontSize: 13.5,
        fontWeight: 600,
      }}
    >
      <input
        type="text"
        inputMode="decimal"
        enterKeyHint="done"
        aria-label={ariaLabel}
        className="num-mono"
        dir="ltr"
        value={text}
        onFocus={() => {
          focused.current = true;
          onFocus?.();
        }}
        onChange={(e) => {
          const next = sanitizeDecimalInput(e.target.value);
          setText(next);
          const parsed = parseOptionalDecimal(next);
          if (parsed !== undefined && parsed > 0) onCommit(parsed);
        }}
        onBlur={() => {
          focused.current = false;
          const parsed = parseOptionalDecimal(text);
          if (parsed === undefined || parsed <= 0) setText(fmt(value));
          else setText(fmt(parsed));
          onBlur?.();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        style={{
          // iOS Safari zooms the page when a focused input has a font-size under 16px (and then
          // pans the page oddly). So the field is 16px and scaled down to the pill's visual 13.5px;
          // the negative margin gives back the layout space the unscaled box would take.
          fontSize: 16,
          transform: `scale(${VISUAL / 16})`,
          width: `${chars + 0.6}ch`,
          minWidth: '2.4ch',
          maxWidth: '7ch',
          marginInline: `calc(${chars + 0.6}ch * ${-(1 - VISUAL / 16) / 2})`,
          padding: 0,
          marginBlock: 0,
          border: 0,
          outline: 0,
          background: 'transparent',
          color: 'inherit',
          fontFamily: 'inherit',
          fontWeight: 'inherit',
          textAlign: 'center',
        }}
      />
      <span aria-hidden>{unit}</span>
    </span>
  );
}
