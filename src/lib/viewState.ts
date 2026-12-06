import { diffDaysIso } from './dateUtils';

/**
 * Remembers where the trainee was (section, journal tab, selected day) so that returning to the
 * app after the OS killed its WebView in the background does not feel like a fresh page load.
 * localStorage (not sessionStorage): sessionStorage does not survive a destroyed WebView.
 * The state expires, and a restored day is never in the future, so the next morning starts on today.
 */
export interface TraineeViewState {
  section: 'journal' | 'metrics' | 'profile';
  journalSubTab: 'meals' | 'activity';
  date: string;
}

/** /api/data returns 14 days of logs; older days load on demand, so do not restore beyond this. */
const MAX_RESTORE_DAYS_BACK = 13;
export const VIEW_STATE_TTL_MS = 6 * 60 * 60 * 1000;
const PREFIX = 'spot_view_state_v1:';
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function parseViewState(
  raw: string | null,
  todayIso: string,
  now: number = Date.now()
): TraineeViewState | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<TraineeViewState> & { savedAt?: number };
    if (typeof v.savedAt !== 'number' || now - v.savedAt > VIEW_STATE_TTL_MS || now < v.savedAt) return null;
    if (v.section !== 'journal' && v.section !== 'metrics' && v.section !== 'profile') return null;
    const journalSubTab = v.journalSubTab === 'activity' ? 'activity' : 'meals';
    const date =
      typeof v.date === 'string' &&
      ISO_DAY.test(v.date) &&
      v.date <= todayIso &&
      diffDaysIso(todayIso, v.date) <= MAX_RESTORE_DAYS_BACK
        ? v.date
        : todayIso;
    return { section: v.section, journalSubTab, date };
  } catch {
    return null;
  }
}

export function readViewState(traineeId: string, todayIso: string): TraineeViewState | null {
  if (typeof window === 'undefined') return null;
  try {
    return parseViewState(window.localStorage.getItem(PREFIX + traineeId), todayIso);
  } catch {
    return null;
  }
}

export function writeViewState(traineeId: string, state: TraineeViewState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PREFIX + traineeId, JSON.stringify({ ...state, savedAt: Date.now() }));
  } catch {
    // storage full / blocked: not critical
  }
}
