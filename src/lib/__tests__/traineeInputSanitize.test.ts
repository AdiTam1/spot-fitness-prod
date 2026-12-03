import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeMeasurementsHistory,
  sanitizeWeeklyCheckIns,
  sanitizeWeightHistory,
} from '../traineeHistorySanitize';
import { mergeHistoryLists, sanitizeTraineeClientHistory } from '../mealHistoryMerge';
import type { MealHistoryEntry } from '@/types/nutrition';

const evil = '<img src=x onerror=alert(1)>';

describe('trainee-submitted array validation', () => {
  it('keeps valid weigh-ins (including the start label and ISO datetimes) and drops junk', () => {
    const out = sanitizeWeightHistory([
      { date: 'התחלה', weight: 80 },
      { date: '2026-11-20', weight: '79.5' },
      { date: '2026-11-01T10:20:00.000Z', weight: 78 },
      { date: '2026-11-21', weight: 'abc' },
      { date: '', weight: 70 },
      null,
      'x',
    ]);
    assert.deepEqual(out, [
      { date: 'התחלה', weight: 80 },
      { date: '2026-11-20', weight: 79.5 },
      { date: '2026-11-01T10:20:00.000Z', weight: 78 },
    ]);
  });

  it('strips markup from dates and rejects non-array input', () => {
    const out = sanitizeWeightHistory([{ date: `2026-11-20${evil}`, weight: 80 }]);
    assert.ok(!out[0].date.includes('<') && !out[0].date.includes('>'));
    assert.deepEqual(sanitizeWeightHistory('nope'), []);
  });

  it('rounds valid check-in ratings, drops check-ins whose ratings are not numbers (no invented values)', () => {
    const out = sanitizeWeeklyCheckIns([
      { id: 'c1', date: '2026-12-01', weightKg: 80, energyLevel: '4', hungerLevel: 2.4, sleepQuality: 5 },
      { id: 'c2', date: '2026-12-02', weightKg: 80, energyLevel: evil, hungerLevel: 3, sleepQuality: 4 },
      { id: 'c3', date: '2026-12-03', weightKg: 80, energyLevel: 9, hungerLevel: 3, sleepQuality: 4 },
    ]);
    assert.deepEqual(out.map((c) => c.id), ['c1']);
    assert.equal(out[0].energyLevel, 4);
    assert.equal(out[0].hungerLevel, 2);
  });

  it('keeps a check-in note verbatim (only trimmed and length-capped), including < and >', () => {
    const [c] = sanitizeWeeklyCheckIns([
      { id: 'c1', date: '2026-12-01', weightKg: 80, energyLevel: 4, hungerLevel: 2, sleepQuality: 5, note: '  אכלתי < 1500 קק"ל  ' },
    ]);
    assert.equal(c.note, 'אכלתי < 1500 קק"ל');
    const [long] = sanitizeWeeklyCheckIns([
      { id: 'c2', date: '2026-12-01', energyLevel: 4, hungerLevel: 2, sleepQuality: 5, note: 'x'.repeat(2000) },
    ]);
    assert.equal(long.note?.length, 600);
    assert.equal(long.weightKg, 0);
  });

  it('drops check-ins without id/date and keeps well-formed ones unchanged', () => {
    const good = { id: 'c1', date: '2026-12-01', weightKg: 80, energyLevel: 4, hungerLevel: 2, sleepQuality: 5, note: 'ok' };
    assert.deepEqual(sanitizeWeeklyCheckIns([good, { date: '2026-12-02' }, { id: 'x' }]), [good]);
  });

  it('measurements keep only known numeric fields within range', () => {
    const out = sanitizeMeasurementsHistory([
      { date: '2026-12-01', chestCm: 100, waistNavelCm: '85', armCm: -5, thighCm: evil, weightKg: 80, extra: 'x' },
    ]);
    assert.deepEqual(out, [{ date: '2026-12-01', chestCm: 100, waistNavelCm: 85, weightKg: 80 }]);
  });
});

const ev = (id: string, ts: string, extra: Partial<MealHistoryEntry> = {}): MealHistoryEntry =>
  ({
    id,
    timestamp: ts,
    timeLabel: '10:00',
    kind: 'manual_edit',
    actorId: 'u1',
    actorName: 'U',
    actorRole: 'trainee',
    summary: 's',
    ...extra,
  }) as MealHistoryEntry;

describe('meal history merge', () => {
  it('server copy wins on id collision (stored events are immutable)', () => {
    const merged = mergeHistoryLists([ev('e1', '2026-12-01T10:00:00Z', { summary: 'server' })], [
      ev('e1', '2026-12-01T10:00:00Z', { summary: 'FORGED' }),
    ]);
    assert.equal(merged?.length, 1);
    assert.equal(merged?.[0].summary, 'server');
  });

  it('sorts newest first, caps at 45, tolerates missing timestamps', () => {
    const many = Array.from({ length: 60 }, (_, i) => ev(`e${i}`, `2026-12-01T10:${String(i).padStart(2, '0')}:00Z`));
    const merged = mergeHistoryLists([], many)!;
    assert.equal(merged.length, 45);
    assert.equal(merged[0].id, 'e59');
    assert.doesNotThrow(() => mergeHistoryLists([{ id: 'x' } as MealHistoryEntry], [ev('y', '2026-12-01T10:00:00Z')]));
  });

  it('trainee-supplied new events cannot pose as coach events and are attributed to the trainee', () => {
    const server = [ev('s1', '2026-12-01T09:00:00Z', { kind: 'coach_edit', actorRole: 'coach', actorName: 'Coach' })];
    const client = [
      ev('s1', '2026-12-01T09:00:00Z', { kind: 'coach_edit', actorRole: 'coach', actorName: 'Coach' }),
      ev('n1', '2026-12-01T11:00:00Z', { kind: 'coach_feedback', actorRole: 'coach', actorName: 'Coach' }),
      ev('n2', '2026-12-01T12:00:00Z', { kind: 'manual_edit', actorRole: 'coach', actorId: 'someone', actorName: 'Boss' }),
      { id: 'bad' } as MealHistoryEntry,
    ];
    const clean = sanitizeTraineeClientHistory(client, server, { id: 'tr-1', name: 'Trainee' })!;
    assert.deepEqual(clean.map((e) => e.id), ['s1', 'n2']);
    const n2 = clean.find((e) => e.id === 'n2')!;
    assert.equal(n2.actorRole, 'trainee');
    assert.equal(n2.actorId, 'tr-1');
    assert.equal(n2.actorName, 'Trainee');
    assert.equal(clean.find((e) => e.id === 's1')!.actorRole, 'coach', 'existing server events are untouched');
  });

  it('rejects new client events of any kind a trainee client never creates (AI, coach, restore, rollback) or dated far ahead', () => {
    const future = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();
    const nearFuture = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const client = [
      ev('r1', '2026-12-01T10:00:00Z', { kind: 'rollback_snapshot' }),
      ev('r2', '2026-12-01T10:00:00Z', { kind: 'restore_deleted' }),
      ev('f1', future),
      ev('ok-skew', nearFuture),
      ev('forged-ai', '2026-12-01T10:00:00Z', { kind: 'ai_analyze' }),
      ev('forged-ai2', '2026-12-01T10:00:00Z', { kind: 'ai_failed' }),
      ev('ok-add', '2026-12-01T10:00:00Z', { kind: 'manual_add' }),
      ev('ok-rm', '2026-12-01T10:00:00Z', { kind: 'manual_remove' }),
    ];
    const clean = sanitizeTraineeClientHistory(client, [], { id: 'tr-1', name: 'T' })!;
    assert.deepEqual(clean.map((e) => e.id), ['ok-skew', 'ok-add', 'ok-rm']);
  });

  it('keeps the SAME event objects when nothing needs to change (so legit saves are not rewritten)', () => {
    const mine = ev('m1', '2026-12-01T10:00:00Z', { kind: 'manual_add', actorId: 'tr-1', actorName: 'T', actorRole: 'trainee' });
    const known = ev('s1', '2026-12-01T09:00:00Z', { kind: 'ai_analyze' });
    const clean = sanitizeTraineeClientHistory([mine, known], [known], { id: 'tr-1', name: 'T' })!;
    assert.equal(clean[0], mine);
    assert.equal(clean[1], known);
  });

  it('passes undefined history through', () => {
    assert.equal(sanitizeTraineeClientHistory(undefined, [], { id: 'a', name: 'b' }), undefined);
  });
});
