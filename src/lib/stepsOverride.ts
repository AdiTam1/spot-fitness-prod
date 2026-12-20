/**
 * Coach step overrides: the single place that decides a day's EFFECTIVE step count.
 *
 * A day stores the latest raw device reading (`deviceSteps*`) and, optionally, a coach override
 * (`stepsOverride`). `steps` is always derived from the two with `computeEffectiveSteps`, so every
 * existing reader of `log.steps` (charts, goals, reports, exports) keeps working unchanged.
 *
 * Every write path (`/api/data` patch-day-metrics, the full-save merge guard, `/api/steps/sync`)
 * goes through `readDayStepsState` -> change the state -> `writeDayStepsState`.
 *
 * Legacy days (stepsSource 'manual', no stepsOverride / deviceSteps) are read as a 'fixed' override
 * of their current value, and are only rewritten in the new shape when a steps write touches them.
 *
 * Pure module: no server or browser imports, safe in both.
 */
import type { DailyLog, StepsOverride, StepsOverrideMode, StepsSyncSource } from '@/types/nutrition';

export const MAX_DAILY_STEPS = 200_000;

export type DeviceStepsSource = Exclude<StepsSyncSource, 'manual'>;

export const STEPS_OVERRIDE_MODES: readonly StepsOverrideMode[] = ['fixed', 'atLeast', 'add'];

/** Every day field owned by this module. */
export const STEPS_FIELDS = [
  'steps',
  'stepsSource',
  'stepsSyncedAt',
  'deviceSteps',
  'deviceStepsSource',
  'deviceStepsSyncedAt',
  'stepsOverride',
] as const;

export interface DeviceStepsReading {
  steps: number;
  source?: DeviceStepsSource;
  syncedAt?: string;
}

export interface DayStepsState {
  device?: DeviceStepsReading;
  override?: StepsOverride;
  /** True when `override` was implied from a legacy manual day rather than stored. */
  legacyManual?: boolean;
}

type StepsOverrideInput = Pick<StepsOverride, 'mode' | 'value'>;

export function isDeviceStepsSource(v: unknown): v is DeviceStepsSource {
  return v === 'health-connect' || v === 'play-services-local' || v === 'device-sensor';
}

export function isStepsOverrideMode(v: unknown): v is StepsOverrideMode {
  return v === 'fixed' || v === 'atLeast' || v === 'add';
}

export function clampSteps(n: unknown): number {
  const num = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.min(MAX_DAILY_STEPS, Math.max(0, Math.round(num)));
}

/**
 * no override -> deviceSteps; fixed -> value; atLeast -> max(value, device); add -> value + device.
 * Clamped to 0..200,000. `undefined` only when there is neither a device reading nor an override.
 */
export function computeEffectiveSteps(
  deviceSteps: number | undefined | null,
  override: StepsOverrideInput | undefined | null
): number | undefined {
  const hasDevice = typeof deviceSteps === 'number' && Number.isFinite(deviceSteps);
  const device = hasDevice ? clampSteps(deviceSteps) : 0;
  if (!override || !isStepsOverrideMode(override.mode)) {
    return hasDevice ? device : undefined;
  }
  const value = clampSteps(override.value);
  switch (override.mode) {
    case 'fixed':
      return value;
    case 'atLeast':
      return clampSteps(Math.max(value, device));
    case 'add':
      return clampSteps(value + device);
  }
}

function cleanIso(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const s = v.slice(0, 40);
  return Number.isFinite(Date.parse(s)) ? s : undefined;
}

function tsOf(iso: string | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** A stored or incoming override, validated; null when it is not a usable override. */
export function sanitizeStepsOverride(raw: unknown, fallbackSetAt = ''): StepsOverride | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isStepsOverrideMode(r.mode)) return null;
  if (typeof r.value !== 'number' && typeof r.value !== 'string') return null;
  const value = Number(r.value);
  if (!Number.isFinite(value)) return null;
  const out: StepsOverride = {
    mode: r.mode,
    value: clampSteps(value),
    setAt: cleanIso(r.setAt) || fallbackSetAt,
  };
  if (typeof r.setBy === 'string' && r.setBy) out.setBy = r.setBy.slice(0, 80);
  return out;
}

/** Reads a day (new or legacy shape) into the canonical device + override state. */
export function readDayStepsState(day: Partial<DailyLog> | undefined | null): DayStepsState {
  if (!day) return {};
  const override = sanitizeStepsOverride(day.stepsOverride) || undefined;
  if (typeof day.deviceSteps === 'number') {
    return {
      device: {
        steps: clampSteps(day.deviceSteps),
        ...(isDeviceStepsSource(day.deviceStepsSource) ? { source: day.deviceStepsSource } : {}),
        ...(cleanIso(day.deviceStepsSyncedAt) ? { syncedAt: cleanIso(day.deviceStepsSyncedAt) } : {}),
      },
      ...(override ? { override } : {}),
    };
  }
  if (override) return { override };
  if (typeof day.steps !== 'number') return {};
  if (day.stepsSource === 'manual') {
    // Legacy manual value: behaves as a 'fixed' override so nothing changes for the user.
    return {
      override: { mode: 'fixed', value: clampSteps(day.steps), setAt: cleanIso(day.stepsSyncedAt) || '' },
      legacyManual: true,
    };
  }
  return {
    device: {
      steps: clampSteps(day.steps),
      ...(isDeviceStepsSource(day.stepsSource) ? { source: day.stepsSource } : {}),
      ...(cleanIso(day.stepsSyncedAt) ? { syncedAt: cleanIso(day.stepsSyncedAt) } : {}),
    },
  };
}

/** Writes the state back into the day: device fields, override, and the derived steps / stepsSource / stepsSyncedAt. */
export function writeDayStepsState<T extends Partial<DailyLog>>(day: T, state: DayStepsState): T {
  const out = { ...day } as T & Partial<DailyLog>;
  for (const k of STEPS_FIELDS) delete out[k];
  const { device, override } = state;
  if (device) {
    out.deviceSteps = clampSteps(device.steps);
    if (device.source) out.deviceStepsSource = device.source;
    if (device.syncedAt) out.deviceStepsSyncedAt = device.syncedAt;
  }
  if (override) out.stepsOverride = { ...override, value: clampSteps(override.value) };
  const effective = computeEffectiveSteps(device?.steps, override);
  if (effective !== undefined) out.steps = effective;
  if (override) out.stepsSource = 'manual';
  else if (device?.source) out.stepsSource = device.source;
  const deviceTs = device?.syncedAt;
  const overrideTs = override?.setAt || undefined;
  const syncedAt = !deviceTs ? overrideTs : !overrideTs ? deviceTs : tsOf(overrideTs) > tsOf(deviceTs) ? overrideTs : deviceTs;
  if (syncedAt && effective !== undefined) out.stepsSyncedAt = syncedAt;
  return out;
}

export function stepsFieldsEqual(a: Partial<DailyLog> | undefined, b: Partial<DailyLog> | undefined): boolean {
  return STEPS_FIELDS.every((k) => JSON.stringify(a?.[k]) === JSON.stringify(b?.[k]));
}

/**
 * Whether an incoming device reading may replace the stored one.
 * - 'older-and-lower' (`/api/data` patch): refused only when it is both lower AND older than the stored reading.
 * - 'lower' (`/api/steps/sync`): refused whenever it is lower (guards a fall back from watch to phone counting).
 */
export function shouldAcceptDeviceReading(
  current: DeviceStepsReading | undefined,
  incoming: DeviceStepsReading,
  policy: 'older-and-lower' | 'lower'
): boolean {
  if (!current) return true;
  if (policy === 'lower') return incoming.steps >= current.steps;
  return !(current.steps > incoming.steps && (current.syncedAt || '') > (incoming.syncedAt || ''));
}

/**
 * Full-save paths (`trainee-self-update`, `coach-update-trainee-log`): the client sends whole days that may be stale.
 * - The override is server-owned here: taken from the server day, never added, changed or dropped by the client copy.
 *   (Coaches set or clear it through patch-day-metrics.)
 * - Device reading: the client's wins only when it is at least as new AND at least as high as the server's.
 * - A day whose steps fields equal the server's is returned untouched (legacy days keep their shape).
 */
export function mergeDayStepsForFullSave<T extends Partial<DailyLog>>(serverDay: Partial<DailyLog> | undefined, clientDay: T): T {
  if (stepsFieldsEqual(serverDay, clientDay)) return clientDay;
  const server = readDayStepsState(serverDay);
  const client = readDayStepsState(clientDay);
  let device = server.device;
  if (client.device) {
    if (!device) {
      device = client.device;
    } else if (client.device.steps >= device.steps && tsOf(client.device.syncedAt) >= tsOf(device.syncedAt)) {
      device = client.device;
    }
  }
  const next = { device, override: server.override };
  const written = writeDayStepsState(clientDay, next);
  // Nothing changed for a legacy server day: keep its stored shape.
  if (serverDay && server.legacyManual && device === server.device) {
    const restored = { ...written } as T & Partial<DailyLog>;
    for (const k of STEPS_FIELDS) {
      delete restored[k];
      if (serverDay[k] !== undefined) (restored as Record<string, unknown>)[k] = serverDay[k];
    }
    return restored;
  }
  return written;
}

export interface StepsPatchContext {
  role: 'trainee' | 'coach' | 'admin';
  actorId?: string;
  nowIso: string;
}

/**
 * Applies the steps part of a patch-day-metrics body. Returns the updated day, or null when nothing changed.
 * - `steps` + a device `stepsSource`: a device reading (any role), stored in deviceSteps*.
 * - `stepsOverride` (object sets, null clears): non-trainee roles only, ignored for trainees. A patch carrying it
 *   is not read as a device reading too.
 * - `steps` + stepsSource 'manual' without `stepsOverride` (older coach clients): a 'fixed' override; ignored for trainees.
 */
export function applyStepsPatch<T extends Partial<DailyLog>>(
  curDay: T,
  patch: Record<string, unknown>,
  ctx: StepsPatchContext
): T | null {
  const canOverride = ctx.role !== 'trainee';
  const state = readDayStepsState(curDay);
  let device = state.device;
  let override = state.override;
  let changed = false;

  // A coach's override patch is not a device reading, even if it carries the client's derived steps fields.
  const isOverridePatch = canOverride && 'stepsOverride' in patch;
  if (!isOverridePatch && typeof patch.steps === 'number' && isDeviceStepsSource(patch.stepsSource)) {
    const incoming: DeviceStepsReading = {
      steps: clampSteps(patch.steps),
      source: patch.stepsSource,
      ...(cleanIso(patch.stepsSyncedAt) ? { syncedAt: cleanIso(patch.stepsSyncedAt) } : {}),
    };
    if (shouldAcceptDeviceReading(device, incoming, 'older-and-lower')) {
      device = { ...incoming, syncedAt: incoming.syncedAt || device?.syncedAt };
      if (!device.syncedAt) delete device.syncedAt;
      changed = true;
    }
  }

  if (canOverride) {
    if ('stepsOverride' in patch) {
      if (patch.stepsOverride === null) {
        if (override) {
          override = undefined;
          changed = true;
        }
      } else {
        const clean = sanitizeStepsOverride(patch.stepsOverride);
        if (clean) {
          override = { mode: clean.mode, value: clean.value, setAt: ctx.nowIso, ...(ctx.actorId ? { setBy: ctx.actorId } : {}) };
          changed = true;
        }
      }
    } else if (patch.stepsSource === 'manual' && typeof patch.steps === 'number') {
      override = { mode: 'fixed', value: clampSteps(patch.steps), setAt: ctx.nowIso, ...(ctx.actorId ? { setBy: ctx.actorId } : {}) };
      changed = true;
    }
  }

  if (!changed) return null;
  return writeDayStepsState(curDay, { device, override });
}

/** The override the coach UI should show for a day: the stored one, or the 'fixed' value of a legacy manual day. */
export function getEffectiveStepsOverride(day: Partial<DailyLog> | undefined | null): StepsOverride | undefined {
  return readDayStepsState(day).override;
}

/** The day's raw device reading (also for legacy days that only have device-sourced `steps`). */
export function getDeviceSteps(day: Partial<DailyLog> | undefined | null): number | undefined {
  return readDayStepsState(day).device?.steps;
}

/** Hebrew line for the trainee ("the count was adjusted by the coach"); only for a stored override. */
export function describeStepsOverrideForTrainee(day: Partial<DailyLog> | undefined | null): string | null {
  const o = sanitizeStepsOverride(day?.stepsOverride);
  if (!o) return null;
  const v = o.value.toLocaleString('he-IL');
  switch (o.mode) {
    case 'fixed':
      return `המאמן קבע ${v} צעדים ליום הזה`;
    case 'atLeast':
      return `המאמן קבע מינימום של ${v} צעדים ליום הזה`;
    case 'add':
      return `כולל תוספת של ${v} צעדים מהמאמן`;
  }
}

export const STEPS_OVERRIDE_MODE_LABELS: Record<StepsOverrideMode, string> = {
  fixed: 'מספר קבוע ליום הזה',
  atLeast: 'מינימום — יתעדכן אם המתאמן יעבור אותו',
  add: 'תוספת למה שהטלפון/שעון ספר',
};
