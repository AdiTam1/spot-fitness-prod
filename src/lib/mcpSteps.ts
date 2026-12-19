/**
 * How the agent (MCP) sees a day's steps: the effective count the app shows, the raw device reading,
 * and the coach's adjustment, if any (see src/lib/stepsOverride.ts). Read only: agents cannot set steps
 * or change the coach's adjustment.
 */
import type { DailyLog } from '@/types/nutrition';
import { readDayStepsState, sanitizeStepsOverride } from '@/lib/stepsOverride';

export type AgentStepsAdjustmentMode = 'fixed' | 'at_least' | 'add';

export interface AgentStepsAdjustment {
  mode: AgentStepsAdjustmentMode;
  value: number;
  set_at: string | null;
}

export interface AgentStepsDay {
  /** What the app shows and counts toward the goal (device reading combined with the coach adjustment). */
  steps: number | null;
  /** Raw count from the phone or watch; null when nothing was synced (or for an older manual entry). */
  device_steps: number | null;
  device_source: string | null;
  coach_adjustment: AgentStepsAdjustment | null;
}

const MODE_FOR_AGENT: Record<'fixed' | 'atLeast' | 'add', AgentStepsAdjustmentMode> = {
  fixed: 'fixed',
  atLeast: 'at_least',
  add: 'add',
};

/** Explains the fields above; sent once per answer (not per day) to keep payloads small. */
export const STEPS_ADJUSTMENT_NOTE =
  '`steps` is what the app shows and counts toward the goal. When `coach_adjustment` is set, the coach adjusted the day: ' +
  "fixed = the coach's number replaces the device count; at_least = the higher of the coach's number and the device count; " +
  'add = the coach\'s number is added to the device count (e.g. a workout without the phone). `device_steps` is the raw phone/watch count. ' +
  "Source 'manual' without coach_adjustment is an older manual entry. Agents cannot change steps or the coach's adjustment.";

export function stepsDayForAgent(day: Partial<DailyLog> | undefined | null): AgentStepsDay {
  const stored = sanitizeStepsOverride(day?.stepsOverride);
  const device = readDayStepsState(day).device;
  return {
    steps: typeof day?.steps === 'number' ? day.steps : null,
    device_steps: device ? device.steps : null,
    device_source: device?.source ?? null,
    coach_adjustment: stored
      ? { mode: MODE_FOR_AGENT[stored.mode], value: stored.value, set_at: stored.setAt || null }
      : null,
  };
}
