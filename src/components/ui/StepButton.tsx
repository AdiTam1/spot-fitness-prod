'use client';

import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';

type Props = {
  /** +1 / -1 */
  dir: 1 | -1;
  ariaLabel: string;
  /** Grams to add (already signed). Called once per tap and repeatedly while held. */
  onStep: (delta: number) => void;
  style?: CSSProperties;
  children: ReactNode;
};

const HOLD_DELAY_MS = 420;
const REPEAT_MS = 90;

/** Repeat size by how long the button has been held: slow and precise first, then faster. */
const repeatDelta = (n: number) => (n < 8 ? 1 : n < 20 ? 5 : 10);

/**
 * +/- button: a tap changes by exactly 1 gram; holding repeats and accelerates (1 → 5 → 10 per tick).
 * Keyboard activation (Enter/Space) steps once. Scrolling that starts on the button cancels the hold.
 */
export default function StepButton({ dir, ariaLabel, onStep, style, children }: Props) {
  const latest = useRef(onStep);
  latest.current = onStep;
  const timer = useRef<number | null>(null);
  const repeated = useRef(false);

  const stop = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      window.clearInterval(timer.current);
      timer.current = null;
    }
  };
  useEffect(() => stop, []);

  const start = () => {
    stop();
    repeated.current = false;
    timer.current = window.setTimeout(() => {
      repeated.current = true;
      let n = 0;
      latest.current(dir * repeatDelta(n++));
      timer.current = window.setInterval(() => latest.current(dir * repeatDelta(n++)), REPEAT_MS);
    }, HOLD_DELAY_MS);
  };

  return (
    <button
      type="button"
      data-no-swipe="true"
      data-haptic="light"
      aria-label={ariaLabel}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onContextMenu={(e) => e.preventDefault()}
      onClick={() => {
        if (repeated.current) {
          repeated.current = false;
          return;
        }
        latest.current(dir);
      }}
      style={{ touchAction: 'manipulation', WebkitTouchCallout: 'none', userSelect: 'none', ...style }}
    >
      {children}
    </button>
  );
}
