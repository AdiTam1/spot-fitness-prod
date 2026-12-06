'use client';

import { useEffect } from 'react';
import { caretIndexFromX, shouldSelectOnFocus } from '@/lib/numericInput';

/** Caret index for a tap at clientX, measured with the input's own font (inputs expose no caret-from-point API). */
function caretIndexAtTap(el: HTMLInputElement, clientX: number): number {
  const text = el.value;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx || !text) return text.length;
  const cs = getComputedStyle(el);
  ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const widths = [0];
  for (let i = 1; i <= text.length; i++) widths.push(ctx.measureText(text.slice(0, i)).width);
  const rect = el.getBoundingClientRect();
  const left = rect.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
  const right = rect.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
  const total = widths[text.length];
  const align = cs.textAlign;
  const rtl = cs.direction === 'rtl';
  const alignRight = align === 'right' || (align === 'start' && rtl) || (align === 'end' && !rtl);
  const startX = align === 'center' ? (left + right) / 2 - total / 2 : alignRight ? right - total : left;
  return caretIndexFromX(widths, startX, clientX);
}

/**
 * Global behavior for numeric inputs, renders nothing:
 *  - The first tap focuses the field and selects the whole value, so a number can be replaced at once.
 *    iOS Safari clears a script selection on the touch's mouseup, so that single event is swallowed.
 *  - A later tap in the already-focused field with everything still selected collapses the selection
 *    and puts the caret where the finger landed (iOS would otherwise keep the selection and show the
 *    copy/paste callout, so the value could never be edited digit by digit).
 */
export function NumericSelectOnFocus() {
  useEffect(() => {
    let focusedAt = 0;
    let wasFocusedOnDown: HTMLInputElement | null = null;

    const onPointerDown = (e: PointerEvent) => {
      const el = e.target as HTMLInputElement | null;
      wasFocusedOnDown = el && shouldSelectOnFocus(el) && document.activeElement === el ? el : null;
    };

    const onClick = (e: MouseEvent) => {
      const el = e.target as HTMLInputElement | null;
      if (!el || el !== wasFocusedOnDown || !shouldSelectOnFocus(el)) return;
      wasFocusedOnDown = null;
      if (Date.now() - focusedAt < 400) return; // the tap that focused the field
      const { value } = el;
      if (!value || el.selectionStart !== 0 || el.selectionEnd !== value.length) return;
      const x = e.clientX;
      window.setTimeout(() => {
        if (document.activeElement !== el) return;
        try {
          const idx = caretIndexAtTap(el, x);
          el.setSelectionRange(idx, idx);
        } catch {
          /* type=number does not support selection ranges */
        }
      }, 0);
    };

    const onFocusIn = (e: FocusEvent) => {
      const el = e.target as HTMLInputElement | null;
      if (!el || !shouldSelectOnFocus(el) || !el.value) return;
      focusedAt = Date.now();

      const initialValue = el.value;
      const selectAll = () => {
        // Never re-select after the user already started typing (value changed).
        if (document.activeElement !== el || el.value !== initialValue) return;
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
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    document.addEventListener('click', onClick, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('click', onClick, true);
    };
  }, []);
  return null;
}
