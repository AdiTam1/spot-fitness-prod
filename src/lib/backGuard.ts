/**
 * Locks for the global Android back handler (InteractionLayer asks `isBackLocked()`).
 * Two kinds of owners, so one can never release the other's lock:
 *  - the forced-update gate, which uses the boolean `setBackLocked` (and also means "the whole screen is taken");
 *  - any number of blocking dialogs, which each `acquireBackLock()` and release their own hold.
 */
let gateLocked = false;
let holders = 0;
const listeners = new Set<() => void>();

function emit(): void {
  Array.from(listeners).forEach((l) => l());
}

export function setBackLocked(next: boolean) {
  if (gateLocked === next) return;
  gateLocked = next;
  emit();
}

export function isBackLocked() {
  return gateLocked || holders > 0;
}

/** True while the forced-update gate owns the screen (nothing else may ask the user anything). */
export function isBlockedByGate() {
  return gateLocked;
}

/** Take a back-button hold; the returned function releases exactly this hold (idempotent). */
export function acquireBackLock(): () => void {
  holders += 1;
  emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders = Math.max(0, holders - 1);
    emit();
  };
}

export function subscribeBackLock(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
