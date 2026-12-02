import type { BodyMeasurementEntry, WeeklyCheckInEntry } from '@/types/nutrition';
import { sanitizeText } from '@/lib/serverAuth';

/** Element-level validation for the arrays a trainee uploads in `trainee-self-update`. Invalid elements are dropped. */

interface WeighInLike {
  date: string;
  weight: number;
}

const rec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const finiteIn = (v: unknown, min: number, max: number): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};

export function sanitizeWeightHistory(raw: unknown): WeighInLike[] {
  if (!Array.isArray(raw)) return [];
  const out: WeighInLike[] = [];
  for (const item of raw) {
    const r = rec(item);
    if (!r) continue;
    const date = sanitizeText(r.date, 40);
    const weight = finiteIn(r.weight, 20, 500);
    if (!date || weight === null) continue;
    out.push({ date, weight });
  }
  return out;
}

export function sanitizeWeeklyCheckIns(raw: unknown): WeeklyCheckInEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: WeeklyCheckInEntry[] = [];
  for (const item of raw) {
    const r = rec(item);
    if (!r) continue;
    const id = sanitizeText(r.id, 80);
    const date = sanitizeText(r.date, 40);
    const energy = finiteIn(r.energyLevel, 1, 5);
    const hunger = finiteIn(r.hungerLevel, 1, 5);
    const sleep = finiteIn(r.sleepQuality, 1, 5);
    // an element without identity or without valid ratings is junk: drop it rather than invent values
    if (!id || !date || energy === null || hunger === null || sleep === null) continue;
    // Free text is kept verbatim (escaped wherever it is rendered; "< 1500" must survive), only length-capped.
    const note = typeof r.note === 'string' ? r.note.trim().slice(0, 600) : '';
    out.push({
      id,
      date,
      weightKg: finiteIn(r.weightKg, 0, 500) ?? 0,
      energyLevel: Math.round(energy),
      hungerLevel: Math.round(hunger),
      sleepQuality: Math.round(sleep),
      ...(note ? { note } : {}),
    });
  }
  return out;
}

const MEASUREMENT_KEYS = ['chestCm', 'waistNavelCm', 'armCm', 'thighCm'] as const;

export function sanitizeMeasurementsHistory(raw: unknown): BodyMeasurementEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: BodyMeasurementEntry[] = [];
  for (const item of raw) {
    const r = rec(item);
    if (!r) continue;
    const date = sanitizeText(r.date, 40);
    if (!date) continue;
    const entry: BodyMeasurementEntry = { date };
    for (const key of MEASUREMENT_KEYS) {
      const n = finiteIn(r[key], 0, 400);
      if (n !== null) entry[key] = n;
    }
    const w = finiteIn(r.weightKg, 20, 500);
    if (w !== null) entry.weightKg = w;
    out.push(entry);
  }
  return out;
}
