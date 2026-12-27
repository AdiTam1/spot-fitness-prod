/**
 * The date rules every agent write follows (same as the app's day picker): coach-locked dates,
 * the coach's past/future window and the observation-day lock. One function so water and the
 * diary tools cannot drift apart.
 */
import { getResolvedTraineeDateRange, isDateActiveForTrainee, isTodayObservationRestricted } from '@/lib/dateUtils';
import { signScopedBlob, verifyScopedBlob } from '@/lib/serverAuth';
import type { TraineeProfile } from '@/types/nutrition';

export type AgentDateDenial = { code: 'DATE_BLOCKED' | 'DATE_NOT_ACTIVE'; message: string };

export function agentDateDenial(t: TraineeProfile, date: string, today: string): AgentDateDenial | null {
  if ((t.blockedDates || []).includes(date)) {
    return { code: 'DATE_BLOCKED', message: 'This date is locked for editing by the coach' };
  }
  if (!isDateActiveForTrainee(date, t, today)) {
    const r = getResolvedTraineeDateRange(t, today);
    return {
      code: 'DATE_NOT_ACTIVE',
      message: isTodayObservationRestricted(t, today)
        ? 'Today is an observation day and the coach limits this trainee to observation days; this date cannot be changed'
        : r.minIso
        ? `The coach lets this trainee change only ${r.minIso} to ${r.maxIso} (plus days that already have meals); this date cannot be changed`
        : `The coach lets this trainee change dates up to ${r.maxIso} only; this date cannot be changed`,
    };
  }
  return null;
}

/**
 * Agents write freely in the last AGENT_WRITE_DAYS_BACK days. Older past dates are allowed only after the user
 * confirmed that exact date: the first call is refused with OLD_DATE_CONFIRM and a signed token, the agent asks the
 * user, then repeats the call with old_date_confirm_token. The coach rules (agentDateDenial) apply either way.
 * The token cannot prove the user was asked; it forces the agent to stop and see the instruction, like the
 * coach-edit dilemma.
 */
export const AGENT_WRITE_DAYS_BACK = 14;
export const OLD_DATE_CONFIRM_TTL_SECONDS = 6 * 60 * 60; // owner decision: 6 hours
const OLD_DATE_SCOPE = 'mcp-old-date';
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function shiftDateKey(dateKey: string, days: number): string {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Input checks before any read: a real YYYY-MM-DD, not in the future. How far back is agentOldDateGate's job. */
export function agentDateInputError(date: string, today: string): string | null {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'date must be YYYY-MM-DD';
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) return 'date must be YYYY-MM-DD';
  if (date > today) return 'Future dates cannot be logged';
  return null;
}

export type OldDateConfirmFail = { code: 'OLD_DATE_CONFIRM'; message: string; details: Record<string, unknown> };

/**
 * null = go ahead (recent date, or a valid confirmation token for this trainee, agent token and date).
 * `alsoDate`: a second day the same call changes (a move). When both are old, one confirmation names both and its token
 * covers exactly that pair.
 * Run it after agentDateDenial so the user is never asked to confirm a date the coach closed.
 */
export function agentOldDateGate(p: {
  traineeId: string;
  agentTokenId?: string;
  date: string;
  alsoDate?: string;
  today: string;
  token?: string;
  tool: string;
}): OldDateConfirmFail | null {
  const oldest = shiftDateKey(p.today, -AGENT_WRITE_DAYS_BACK);
  const dates = [...new Set([p.date, ...(p.alsoDate ? [p.alsoDate] : [])])].filter((d) => d < oldest).sort();
  if (dates.length === 0) return null;
  const bind = { tr: p.traineeId, ag: p.agentTokenId ?? '', date: dates.join(',') };
  if (p.token) {
    const v = verifyScopedBlob<{ tr: string; ag: string; date: string }>(OLD_DATE_SCOPE, p.token);
    if (v && v.tr === bind.tr && v.ag === bind.ag && v.date === bind.date) return null;
  }
  const token = signScopedBlob(OLD_DATE_SCOPE, bind, OLD_DATE_CONFIRM_TTL_SECONDS);
  const info = dates.map((date) => ({
    date,
    weekday: WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()],
    days_ago: Math.round((Date.parse(`${p.today}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000),
  }));
  const hours = OLD_DATE_CONFIRM_TTL_SECONDS / 3600;
  return {
    code: 'OLD_DATE_CONFIRM',
    message:
      `${info.map((i) => `${i.date} (${i.weekday}, ${i.days_ago} days ago)`).join(' and ')} ${info.length > 1 ? 'are' : 'is'} more than ${AGENT_WRITE_DAYS_BACK} days back, so NOTHING was changed. ` +
      `Ask the user, in their language, to confirm they mean ${info.map((i) => `${i.weekday} ${i.date}, ${i.days_ago} days ago`).join(', and ')}, and wait for a clear yes. ` +
      `Only after that, call ${p.tool} again with the same arguments plus old_date_confirm_token="${token}". ` +
      `The token works for ${info.length > 1 ? 'these two dates together' : 'this date'} only, for ${hours} hours, in any write tool. If the user meant another date, use that date instead.`,
    details: { ...info[0], ...(info.length > 1 ? { dates: info } : {}), old_date_confirm_token: token, token_valid_minutes: hours * 60 },
  };
}
