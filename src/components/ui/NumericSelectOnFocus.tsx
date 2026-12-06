'use client';

import { useEffect } from 'react';
import { shouldSelectOnFocus } from '@/lib/numericInput';

/**
 * Global behavior: focusing a numeric input selects its whole value, so the
 * user can type a replacement immediately. Renders nothing.
 * iOS Safari clears the selection on the touch's mouseup, so that single
 * event is swallowed right after focus.
 */
export function NumericSelectOnFocus() {
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target as HTMLInputElement | null;
      if (!el || !shouldSelectOnFocus(el) || !el.value) return;

      const selectAll = () => {
        if (document.activeElement !== el) return;
        try {
          el.select();
        } catch {
          /* some input types do not support selection */
        }
      };
      selectAll();
      requestAnimationFrame(selectAll);

      const swallow = (ev: Event) => {
        ev.preventDefault();
        cleanup();
      };
      const cleanup = () => {
        el.removeEventListener('mouseup', swallow);
        el.removeEventListener('touchend', swallow);
        window.clearTimeout(timer);
      };
      const timer = window.setTimeout(cleanup, 500);
      el.addEventListener('mouseup', swallow, { once: true });
      el.addEventListener('touchend', swallow, { once: true });
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);
  return null;
}
