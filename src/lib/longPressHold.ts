/**
 * After a long press opened a menu the finger is still on the screen, and the browser would scroll the page with its
 * next small move (and the scroll closes the menu). `holdScrollForTouch()` blocks that until the finger is lifted.
 *
 * The browser decides at touch START whether a page may block a scroll, so the element needs its listener from the
 * beginning: put `ref={touchScrollHoldRef}` on every element that has a long press. A normal scroll is not affected.
 */
let held = false;

const release = () => {
  held = false;
};

export function holdScrollForTouch(): void {
  held = true;
}

const onTouchMove = (e: TouchEvent) => {
  if (held && e.cancelable) e.preventDefault();
};

/** Ref callback (React 19: the returned function is its cleanup). React's own touch listeners cannot do this: they are passive. */
export function touchScrollHoldRef(el: HTMLElement | null): (() => void) | undefined {
  if (!el) return undefined;
  el.addEventListener('touchstart', release, { passive: true });
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  el.addEventListener('touchend', release, { passive: true });
  el.addEventListener('touchcancel', release, { passive: true });
  return () => {
    el.removeEventListener('touchstart', release);
    el.removeEventListener('touchmove', onTouchMove);
    el.removeEventListener('touchend', release);
    el.removeEventListener('touchcancel', release);
  };
}
