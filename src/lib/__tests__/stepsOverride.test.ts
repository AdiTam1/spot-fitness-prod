import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStepsPatch,
  computeEffectiveSteps,
  getEffectiveStepsOverride,
  MAX_DAILY_STEPS,
  mergeDayStepsForFullSave,
  readDayStepsState,
  shouldAcceptDeviceReading,
  writeDayStepsState,
} from '../stepsOverride';
import type { DailyLog } from '@/types/nutrition';

const base = (extra: Partial<DailyLog> = {}): DailyLog => ({
  date: '2026-12-01',
  dayType: 'workout',
  waterCups: 0,
  waterGoal: 12,
  meals: {},
  ...extra,
});
const NOW = '2026-12-01T12:00:00.000Z';

describe('computeEffectiveSteps', () => {
  it('no override -> the device reading (undefined when there is none)', () => {
    assert.equal(computeEffectiveSteps(4200, undefined), 4200);
    assert.equal(computeEffectiveSteps(4200, null), 4200);
    assert.equal(computeEffectiveSteps(undefined, undefined), undefined);
  });

  it("'fixed' ignores the device", () => {
    assert.equal(computeEffectiveSteps(4200, { mode: 'fixed', value: 8000 }), 8000);
    assert.equal(computeEffectiveSteps(12000, { mode: 'fixed', value: 8000 }), 8000);
    assert.equal(computeEffectiveSteps(undefined, { mode: 'fixed', value: 8000 }), 8000);
  });

  it("'atLeast' follows the device once it passes the coach's number", () => {
    assert.equal(computeEffectiveSteps(4200, { mode: 'atLeast', value: 8000 }), 8000);
    assert.equal(computeEffectiveSteps(9100, { mode: 'atLeast', value: 8000 }), 9100);
    assert.equal(computeEffectiveSteps(undefined, { mode: 'atLeast', value: 8000 }), 8000);
  });

  it("'add' adds to the device reading", () => {
    assert.equal(computeEffectiveSteps(4200, { mode: 'add', value: 3000 }), 7200);
    assert.equal(computeEffectiveSteps(undefined, { mode: 'add', value: 3000 }), 3000);
  });

  it('clamps to 0..200,000 and rounds', () => {
    assert.equal(computeEffectiveSteps(190_000, { mode: 'add', value: 50_000 }), MAX_DAILY_STEPS);
    assert.equal(computeEffectiveSteps(5, { mode: 'fixed', value: 999_999 }), MAX_DAILY_STEPS);
    assert.equal(computeEffectiveSteps(-50, undefined), 0);
    assert.equal(computeEffectiveSteps(1000.6, { mode: 'fixed', value: -10 }), 0);
    assert.equal(computeEffectiveSteps(300_000, undefined), MAX_DAILY_STEPS);
    assert.equal(computeEffectiveSteps(10.4, { mode: 'add', value: 0.6 }), 11);
  });
});

describe('readDayStepsState / writeDayStepsState', () => {
  it('reads a legacy manual day as a fixed override', () => {
    const s = readDayStepsState(base({ steps: 6000, stepsSource: 'manual', stepsSyncedAt: NOW }));
    assert.deepEqual(s.override, { mode: 'fixed', value: 6000, setAt: NOW });
    assert.equal(s.device, undefined);
    assert.equal(s.legacyManual, true);
    assert.deepEqual(getEffectiveStepsOverride(base({ steps: 6000, stepsSource: 'manual' })), { mode: 'fixed', value: 6000, setAt: '' });
  });

  it('reads a legacy device day as a device reading', () => {
    const s = readDayStepsState(base({ steps: 5100, stepsSource: 'health-connect', stepsSyncedAt: NOW }));
    assert.deepEqual(s.device, { steps: 5100, source: 'health-connect', syncedAt: NOW });
    assert.equal(s.override, undefined);
  });

  it('writes steps / stepsSource from the state', () => {
    const withOverride = writeDayStepsState(base(), {
      device: { steps: 4000, source: 'device-sensor', syncedAt: NOW },
      override: { mode: 'add', value: 2500, setAt: NOW, setBy: 'c1' },
    });
    assert.equal(withOverride.steps, 6500);
    assert.equal(withOverride.stepsSource, 'manual');
    assert.equal(withOverride.deviceSteps, 4000);
    assert.equal(withOverride.deviceStepsSource, 'device-sensor');
    const noOverride = writeDayStepsState(withOverride, { device: readDayStepsState(withOverride).device });
    assert.equal(noOverride.steps, 4000);
    assert.equal(noOverride.stepsSource, 'device-sensor');
    assert.equal(noOverride.stepsOverride, undefined);
    const empty = writeDayStepsState(withOverride, {});
    assert.equal(empty.steps, undefined);
    assert.equal(empty.stepsSource, undefined);
  });
});

describe('shouldAcceptDeviceReading', () => {
  const cur = { steps: 9000, syncedAt: '2026-12-01T20:00:00.000Z' };
  it("'older-and-lower' refuses only a reading that is both", () => {
    assert.equal(shouldAcceptDeviceReading(cur, { steps: 100, syncedAt: '2026-12-01T08:00:00.000Z' }, 'older-and-lower'), false);
    assert.equal(shouldAcceptDeviceReading(cur, { steps: 100, syncedAt: '2026-12-01T21:00:00.000Z' }, 'older-and-lower'), true);
    assert.equal(shouldAcceptDeviceReading(cur, { steps: 9500, syncedAt: '2026-12-01T08:00:00.000Z' }, 'older-and-lower'), true);
  });
  it("'lower' refuses any lower reading", () => {
    assert.equal(shouldAcceptDeviceReading(cur, { steps: 8999, syncedAt: '2026-12-01T21:00:00.000Z' }, 'lower'), false);
    assert.equal(shouldAcceptDeviceReading(cur, { steps: 9000 }, 'lower'), true);
    assert.equal(shouldAcceptDeviceReading(undefined, { steps: 1 }, 'lower'), true);
  });
});

describe('applyStepsPatch', () => {
  const coach = { role: 'coach' as const, actorId: 'coach-1', nowIso: NOW };
  const trainee = { role: 'trainee' as const, actorId: 't-1', nowIso: NOW };

  it('a device reading never replaces the override, and steps is recomputed', () => {
    const withOverride = applyStepsPatch(base({ steps: 3000, stepsSource: 'health-connect', stepsSyncedAt: '2026-12-01T08:00:00.000Z' }), { stepsOverride: { mode: 'atLeast', value: 8000 } }, coach)!;
    assert.equal(withOverride.steps, 8000);
    assert.deepEqual(withOverride.stepsOverride, { mode: 'atLeast', value: 8000, setAt: NOW, setBy: 'coach-1' });
    assert.equal(withOverride.deviceSteps, 3000);
    const synced = applyStepsPatch(withOverride, { steps: 9500, stepsSource: 'health-connect', stepsSyncedAt: '2026-12-01T22:00:00.000Z' }, trainee)!;
    assert.equal(synced.steps, 9500);
    assert.equal(synced.deviceSteps, 9500);
    assert.equal(synced.stepsOverride?.mode, 'atLeast');
    assert.equal(synced.stepsSource, 'manual');
  });

  it('trainees can neither set nor clear the override, nor enter manual steps', () => {
    const d = base({ steps: 5000, stepsSource: 'manual' });
    assert.equal(applyStepsPatch(base(), { stepsOverride: { mode: 'fixed', value: 99999 } }, trainee), null);
    assert.equal(applyStepsPatch(d, { stepsOverride: null }, trainee), null);
    assert.equal(applyStepsPatch(base(), { steps: 12345, stepsSource: 'manual' }, trainee), null);
  });

  it('an older coach client sending manual steps sets a fixed override', () => {
    const d = applyStepsPatch(base({ steps: 2000, stepsSource: 'device-sensor' }), { steps: 7000, stepsSource: 'manual' }, coach)!;
    assert.equal(d.steps, 7000);
    assert.equal(d.stepsOverride?.mode, 'fixed');
    assert.equal(d.deviceSteps, 2000);
  });

  it('clearing falls back to the device reading', () => {
    const d = applyStepsPatch(base({ deviceSteps: 4100, deviceStepsSource: 'health-connect', stepsOverride: { mode: 'add', value: 2000, setAt: NOW }, steps: 6100, stepsSource: 'manual' }), { stepsOverride: null }, coach)!;
    assert.equal(d.steps, 4100);
    assert.equal(d.stepsSource, 'health-connect');
    assert.equal(d.stepsOverride, undefined);
  });

  it('an invalid override object is ignored', () => {
    assert.equal(applyStepsPatch(base(), { stepsOverride: { mode: 'double', value: 5 } }, coach), null);
    assert.equal(applyStepsPatch(base(), { stepsOverride: { mode: 'fixed', value: 'x' } }, coach), null);
  });
});

describe('mergeDayStepsForFullSave', () => {
  const server = base({
    deviceSteps: 5000,
    deviceStepsSource: 'health-connect',
    deviceStepsSyncedAt: '2026-12-01T10:00:00.000Z',
    stepsOverride: { mode: 'add', value: 3000, setAt: NOW, setBy: 'c' },
    steps: 8000,
    stepsSource: 'manual',
    stepsSyncedAt: NOW,
  });

  it('a stale client day without the override does not erase it', () => {
    const stale = base({ steps: 4000, stepsSource: 'health-connect', stepsSyncedAt: '2026-12-01T09:00:00.000Z', waterCups: 4 });
    const out = mergeDayStepsForFullSave(server, stale);
    assert.deepEqual(out.stepsOverride, server.stepsOverride);
    assert.equal(out.deviceSteps, 5000);
    assert.equal(out.steps, 8000);
    assert.equal(out.waterCups, 4, 'the rest of the client day is kept');
  });

  it('a newer, higher client device reading is taken and the override still applies', () => {
    const client = base({ steps: 6200, stepsSource: 'health-connect', stepsSyncedAt: '2026-12-01T13:00:00.000Z' });
    const out = mergeDayStepsForFullSave(server, client);
    assert.equal(out.deviceSteps, 6200);
    assert.equal(out.steps, 9200);
  });

  it('the client cannot add an override of its own', () => {
    const plain = base({ steps: 3000, stepsSource: 'device-sensor', stepsSyncedAt: '2026-12-01T10:00:00.000Z' });
    const client = { ...plain, stepsOverride: { mode: 'fixed' as const, value: 20000, setAt: NOW }, steps: 20000, stepsSource: 'manual' as const };
    const out = mergeDayStepsForFullSave(plain, client);
    assert.equal(out.stepsOverride, undefined);
    assert.equal(out.steps, 3000);
  });

  it('a legacy manual server day is returned in its stored shape when nothing changed', () => {
    const legacy = base({ steps: 6000, stepsSource: 'manual', stepsSyncedAt: NOW });
    assert.equal(mergeDayStepsForFullSave(legacy, { ...legacy, waterCups: 3 }).steps, 6000);
    const out = mergeDayStepsForFullSave(legacy, { ...legacy, steps: undefined, stepsSource: undefined, waterCups: 3 });
    assert.equal(out.steps, 6000);
    assert.equal(out.stepsSource, 'manual');
    assert.equal(out.stepsOverride, undefined, 'no new fields written');
    assert.equal(out.deviceSteps, undefined);
  });
});
