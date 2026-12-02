import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CARDIO_SESSIONS_PER_DAY,
  buildCardioLog,
  cardioPaceLabel,
  cardioSpeedKmh,
  cardioTotalsForLogs,
  checkCardioSpeed,
  formatCardioSummary,
  getCardioSessions,
  getWeeklyCardioMinutesTarget,
  normalizeCardioSessions,
} from '../cardio';
import type { DailyCardioLog, TraineeProfile } from '../../types/nutrition';
import { detectTraineeActivityEvents } from '../coachAlertDetector';

describe('cardio speed / pace', () => {
  it('computes km/h and m:ss pace', () => {
    assert.equal(cardioSpeedKmh(30, 3), 6);
    assert.equal(cardioPaceLabel(30, 5), '6:00');
    assert.equal(cardioPaceLabel(25, 4), '6:15');
    assert.equal(cardioSpeedKmh(30, undefined), undefined);
    assert.equal(cardioSpeedKmh(0, 3), undefined);
  });

  it('flags impossible speeds hard and unusual ones softly', () => {
    assert.equal(checkCardioSpeed('fast-run', 10, 20), 'impossible'); // 120 km/h
    assert.equal(checkCardioSpeed('slow-walk', 600, 0.1), 'impossible'); // 0.01 km/h
    assert.equal(checkCardioSpeed('slow-walk', 60, 9), 'fast'); // 9 km/h walking slowly
    assert.equal(checkCardioSpeed('fast-run', 60, 4), 'slow'); // 4 km/h "fast run"
    assert.equal(checkCardioSpeed('fast-walk', 60, 5.5), 'ok');
    assert.equal(checkCardioSpeed('fast-walk', 60, undefined), 'none');
  });
});

describe('normalizeCardioSessions / buildCardioLog', () => {
  it('derives completed / mode / total minutes from the sessions', () => {
    const log = buildCardioLog([
      { id: 'a', intensity: 'fast-walk', durationMinutes: 30, distanceKm: 3.2 },
      { id: 'b', intensity: 'slow-run', durationMinutes: 20 },
    ]);
    assert.equal(log.completed, true);
    assert.equal(log.mode, 'run');
    assert.equal(log.durationMinutes, 50);
    assert.equal(log.sessions?.length, 2);
  });

  it('an empty / invalid list means "not completed" and carries no sessions', () => {
    const empty = { completed: false, sessions: [] };
    assert.deepEqual(buildCardioLog([]), empty);
    assert.deepEqual(buildCardioLog('nope'), empty);
    assert.deepEqual(buildCardioLog([{ intensity: 'flying', durationMinutes: 30 }]), empty);
    assert.deepEqual(buildCardioLog([{ intensity: 'fast-walk', durationMinutes: 0 }]), empty);
  });

  it('clamps duration, rounds, and drops an impossible distance but keeps the session', () => {
    const [s] = normalizeCardioSessions([
      { id: 'x', intensity: 'slow-walk', durationMinutes: 99999, distanceKm: 5 },
    ]);
    assert.equal(s.durationMinutes, 600);
    const [t] = normalizeCardioSessions([{ id: 'y', intensity: 'fast-run', durationMinutes: 10, distanceKm: 50 }]);
    assert.equal(t.distanceKm, undefined, '300 km/h is dropped');
    assert.equal(t.durationMinutes, 10);
    const [u] = normalizeCardioSessions([{ id: 'z', intensity: 'fast-walk', durationMinutes: 30.4, distanceKm: 3.14159 }]);
    assert.equal(u.durationMinutes, 30);
    assert.equal(u.distanceKm, 3.14);
  });

  it('caps the number of sessions, dedupes ids, repairs bad ids and caps the day at 24h', () => {
    const many = Array.from({ length: 50 }, () => ({ id: 'same', intensity: 'slow-walk', durationMinutes: 10 }));
    const out = normalizeCardioSessions(many);
    assert.equal(out.length, MAX_CARDIO_SESSIONS_PER_DAY);
    assert.equal(new Set(out.map((s) => s.id)).size, out.length);

    const bad = normalizeCardioSessions([{ id: '<script>', intensity: 'slow-walk', durationMinutes: 5 }]);
    assert.match(bad[0].id, /^[A-Za-z0-9_-]+$/);

    const tooLong = normalizeCardioSessions([
      { id: 'a', intensity: 'slow-walk', durationMinutes: 600 },
      { id: 'b', intensity: 'slow-walk', durationMinutes: 600 },
      { id: 'c', intensity: 'slow-walk', durationMinutes: 600 },
    ]);
    assert.equal(tooLong.reduce((n, s) => n + s.durationMinutes, 0) <= 1440, true);
  });
});

describe('legacy logs (no sessions array)', () => {
  it('map to one session so totals still count; the label decides fast vs slow walk', () => {
    const slow = getCardioSessions({ completed: true, mode: 'walk', label: 'הליכה (35 דק׳)', durationMinutes: 35 });
    assert.equal(slow.length, 1);
    assert.equal(slow[0].intensity, 'slow-walk');
    const fast = getCardioSessions({ completed: true, mode: 'walk', label: 'הליכה מהירה (45 דק׳)', durationMinutes: 45 });
    assert.equal(fast[0].intensity, 'fast-walk');
    const run = getCardioSessions({ completed: true, mode: 'run', label: 'ריצה (25 דק׳)', durationMinutes: 25 });
    assert.equal(run[0].intensity, 'slow-run');
    assert.deepEqual(getCardioSessions({ completed: false }), []);
    assert.deepEqual(getCardioSessions(undefined), []);
  });
});

describe('weekly totals and target', () => {
  const logs: Record<string, { cardioLog?: DailyCardioLog }> = {
    '2026-12-01': { cardioLog: buildCardioLog([{ id: 'a', intensity: 'fast-walk', durationMinutes: 40, distanceKm: 4 }]) },
    '2026-12-02': {
      cardioLog: buildCardioLog([
        { id: 'b', intensity: 'slow-run', durationMinutes: 20, distanceKm: 2.5 },
        { id: 'c', intensity: 'slow-walk', durationMinutes: 15 },
      ]),
    },
    '2026-12-03': { cardioLog: { completed: true, mode: 'walk', label: 'הליכה (35 דק׳)', durationMinutes: 35 } },
    '2026-12-04': { cardioLog: { completed: false } },
    '2026-12-09': { cardioLog: buildCardioLog([{ id: 'd', intensity: 'fast-run', durationMinutes: 99 }]) },
  };
  const week = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'];

  it('sums minutes, km, sessions and active days only for the requested dates (legacy included)', () => {
    const t = cardioTotalsForLogs(logs, week);
    assert.equal(t.minutes, 40 + 20 + 15 + 35);
    assert.equal(t.km, 6.5);
    assert.equal(t.sessions, 4);
    assert.equal(t.activeDays, 3);
    assert.deepEqual(cardioTotalsForLogs(undefined, week), { minutes: 0, km: 0, sessions: 0, activeDays: 0 });
  });

  it('uses the explicit weekly minutes goal, else sessions × default minutes', () => {
    assert.equal(getWeeklyCardioMinutesTarget({ weeklyCardioTarget: 3, cardioTargetMinutes: 35 }), 105);
    assert.equal(getWeeklyCardioMinutesTarget({ weeklyCardioTarget: 3, cardioTargetMinutes: 35, weeklyCardioMinutesTarget: 200 }), 200);
    assert.equal(getWeeklyCardioMinutesTarget(undefined), 105);
    assert.equal(getWeeklyCardioMinutesTarget({ weeklyCardioMinutesTarget: 0 }), 0, 'explicit 0 = no goal');
    assert.equal(getWeeklyCardioMinutesTarget({ weeklyCardioMinutesTarget: null as unknown as number }), 105, 'null = not set');
  });

  it('formats a one-line summary for alerts / exports', () => {
    assert.equal(
      formatCardioSummary(logs['2026-12-01'].cardioLog),
      'הליכה מהירה · 40 דק׳ · 4 ק״מ'
    );
    assert.equal(formatCardioSummary({ completed: false }), '');
    assert.equal(formatCardioSummary(buildCardioLog([])), '');
  });
});

describe('coach alerts for cardio', () => {
  const mk = (cardioLog?: DailyCardioLog) =>
    ({ id: 't', name: 'T', logs: { '2026-12-01': { date: '2026-12-01', dayType: 'workout', waterCups: 0, waterGoal: 12, meals: {}, ...(cardioLog ? { cardioLog } : {}) } } }) as unknown as TraineeProfile;
  const cardioEvents = (a: TraineeProfile, b: TraineeProfile) =>
    detectTraineeActivityEvents(a, b).filter((e) => e.emoji === '🏃');

  it('alerts once for a new session, not when the same session is edited or removed', () => {
    const one = buildCardioLog([{ id: 'a', intensity: 'fast-walk', durationMinutes: 30 }]);
    const edited = buildCardioLog([{ id: 'a', intensity: 'fast-walk', durationMinutes: 30, distanceKm: 3 }]);
    const two = buildCardioLog([
      { id: 'a', intensity: 'fast-walk', durationMinutes: 30 },
      { id: 'b', intensity: 'slow-run', durationMinutes: 20 },
    ]);
    const added = cardioEvents(mk(), mk(one));
    assert.equal(added.length, 1);
    assert.match(added[0].text, /הליכה מהירה · 30 דק׳/);
    assert.equal(cardioEvents(mk(one), mk(edited)).length, 0, 'km added later: no second push');
    assert.equal(cardioEvents(mk(one), mk(two)).length, 1);
    assert.equal(cardioEvents(mk(two), mk(one)).length, 0, 'removal: no alert');
  });

  it('a legacy entry left unchanged does not alert', () => {
    const legacy: DailyCardioLog = { completed: true, mode: 'walk', label: 'הליכה (35 דק׳)', durationMinutes: 35 };
    assert.equal(cardioEvents(mk(legacy), mk({ ...legacy })).length, 0);
  });
});
