import { useSyncExternalStore } from 'react';
import type { MealClipboard } from './mealClipboard';

/**
 * The in-app food clipboard: memory only (nothing on the device or the server), alive until the app closes, another
 * copy replaces it, or the signed-in user changes (page.tsx clears it, so it never reaches another account).
 */
let current: MealClipboard | null = null;
const listeners = new Set<() => void>();

export const getFoodClipboard = (): MealClipboard | null => current;

export function setFoodClipboard(next: MealClipboard | null): void {
  if (current === next) return;
  current = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const useFoodClipboard = (): MealClipboard | null => useSyncExternalStore(subscribe, getFoodClipboard, () => null);

/** Text for other apps. Best effort: the in-app copy does not depend on it. */
export function writeSystemClipboard(text: string): void {
  try {
    void navigator.clipboard?.writeText(text).catch(() => {});
  } catch {
    /* not available here */
  }
}
