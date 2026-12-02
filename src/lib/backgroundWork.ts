import { waitUntil } from '@vercel/functions';

/**
 * Fire-and-forget work that must still finish on Vercel after the response is sent
 * (a bare `void promise` can be frozen with the function). Outside the Vercel runtime
 * (local dev, tests, worker) it simply runs detached. Failures are swallowed: this is best-effort work.
 */
export function runInBackground(work: Promise<unknown>): void {
  const safe = work.catch(() => undefined);
  try {
    waitUntil(safe);
  } catch {
    // not running on Vercel: the detached promise keeps running on its own
  }
}
