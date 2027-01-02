import type { MealHistoryEntry } from '@/types/nutrition';

const TZ = 'Asia/Jerusalem';

/** "יום ד׳ 02.12.2026" for a YYYY-MM-DD date or an ISO timestamp (shown in Israel time). */
export function formatDayHe(value?: string): string {
  if (!value) return '';
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00Z`) : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const weekday = d.toLocaleDateString('he-IL', { weekday: 'short', timeZone: TZ });
  // assembled from parts so every WebView prints the same DD.MM.YYYY
  const parts = new Intl.DateTimeFormat('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: TZ }).formatToParts(d);
  const pick = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${weekday} ${pick('day')}.${pick('month')}.${pick('year')}`;
}

/** "10:42" in Israel time for an ISO timestamp. */
export function formatTimeHe(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ });
}

/** YYYY-MM-DD of an ISO timestamp in Israel time; '' when it cannot be read. */
export function israelDayKey(iso?: string): string {
  const d = new Date(iso || '');
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-CA', { timeZone: TZ });
}

/**
 * The time to show for a history event. Always from the exact timestamp: events the server wrote before 2027-01 have
 * a `timeLabel` in UTC (two or three hours early).
 */
export function historyTime(ev: Pick<MealHistoryEntry, 'timestamp' | 'timeLabel'>): string {
  return formatTimeHe(ev.timestamp) || ev.timeLabel || '';
}

/** "31.12 09:10": a version named inside a summary text. */
export function historyDateTime(ev: Pick<MealHistoryEntry, 'timestamp' | 'timeLabel'>): string {
  const day = israelDayKey(ev.timestamp);
  return [day ? `${day.slice(8, 10)}.${day.slice(5, 7)}` : '', historyTime(ev)].filter(Boolean).join(' ');
}

/** Title of a day separator in the history list. */
export function historyDayTitle(dayKey: string, nowIso = new Date().toISOString()): string {
  const today = israelDayKey(nowIso);
  if (dayKey === today) return 'היום';
  const yesterday = new Date(`${today}T12:00:00Z`);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  if (dayKey === yesterday.toISOString().slice(0, 10)) return 'אתמול';
  return formatDayHe(dayKey);
}
