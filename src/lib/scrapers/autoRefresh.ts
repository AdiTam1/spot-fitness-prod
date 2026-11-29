/**
 * Opt-in auto refresh of the worker-health card (admin scrapers tab).
 * Deliberately conservative because every poll is Vercel Fast Origin Transfer:
 * off by default, not persisted, only while the tab is visible, stops by itself after MAX_MS.
 */
export const AUTO_REFRESH_INTERVAL_MS = 30_000;
export const AUTO_REFRESH_MAX_MS = 20 * 60_000;

export type AutoRefreshDecision = 'refresh' | 'skip' | 'expired';

export function decideAutoRefresh(input: {
  enabledAtMs: number;
  nowMs: number;
  tabVisible: boolean;
}): AutoRefreshDecision {
  if (input.nowMs - input.enabledAtMs >= AUTO_REFRESH_MAX_MS) return 'expired';
  return input.tabVisible ? 'refresh' : 'skip';
}

/** Minutes left until auto refresh switches itself off (never negative). */
export function autoRefreshMinutesLeft(enabledAtMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((AUTO_REFRESH_MAX_MS - (nowMs - enabledAtMs)) / 60_000));
}
