import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CARDIO_SESSIONS_PER_DAY,
  buildCardioLog,
  CARDIO_INTENSITIES,
} from '../cardio';
import {
  STEPS_HISTORY_MAX_DAYS,
  buildStepsHistory,
  clampHistoryDays,
  decodeStepsHistory,
  earliestLogDate,
  maxPeriodOffset,
  mergeStepsDays,
  needsOlderDays,
  stepsAxis,
  summarizeSteps,
  windowDates,
} from '../stepsHistory';
import { STEPS_HISTORY_TTL_MS, clearStepsHistoryCache, loadStepsHistory } from '../stepsHistoryClient';

const cardio = (...s: Array<[string, number, number?]>) =>
  buildCardioLog(s.map(([intensity, durationMinutes, distanceKm], i) => ({ id: `s${i}`, intensity, durationMinutes, ...(distanceKm ? { distanceKm } : {}) })));

describe('wire format', () => {
  it('pins the intensity order the positional tuples depend on', () => {
    assert.deepEqual([...CARDIO_INTENSITIES], ['slow-walk', 'fast-walk', 'slow-run', 'fast-run']);
  });

  it('projects only days in range that have steps or cardio, oldest first, ignoring junk keys', () => {
    const logs = {
      '2026-12-03': { steps: 100 },
      '2026-12-01': { steps: 8000, cardioLog: cardio(['fast-walk', 30, 3.2], ['slow-run', 20]) },
      '2026-12-02': { waterCups: 3 }, // nothing relevant
      '2026-11-20': { steps: 5 }, // out of range
      __profile_meta: { steps: 999 },
      'not-a-date': { steps: 1 },
      '2026-11-30': { cardioLog: { completed: true, mode: 'walk' as const, label: 'הליכה (35 דק׳)', durationMinutes: 35 } }, // legacy
      '2026-11-29': { steps: 0 }, // a real zero is kept
      '2026-11-28': { steps: -5, cardioLog: { completed: false, sessions: [] } }, // junk steps + empty cardio => dropped
    };
    const out = buildStepsHistory(logs as never, '2026-11-25', '2026-12-03');
    assert.deepEqual(out, [
      ['2026-11-29', 0, []],
      ['2026-11-30', null, [[0, 35, 0]]],
      ['2026-12-01', 8000, [[1, 30, 3.2], [2, 20, 0]]],
      ['2026-12-03', 100, []],
    ]);
  });

  it('round-trips through decode with the same totals', () => {
    const logs = { '2026-12-01': { steps: 8000, cardioLog: cardio(['fast-walk', 30, 3.2], ['slow-run', 20, 2.5]) } };
    const decoded = decodeStepsHistory({ days: buildStepsHistory(logs as never, '2026-12-01', '2026-12-01') });
    const d = decoded.get('2026-12-01')!;
    assert.equal(d.steps, 8000);
    assert.equal(d.minutes, 50);
    assert.equal(d.km, 5.7);
    assert.deepEqual(d.sessions.map((s) => s.intensity), ['fast-walk', 'slow-run']);
  });

  it('decode ignores malformed rows and out-of-range intensities, and never throws on hostile input', () => {
    const m = decodeStepsHistory({
      days: [
        null, 5, 'x', [], ['bad-date', 1, []], ['2026-12-01', 'abc', [[9, 30, 0], [1, 0, 0], [1, 25, 'x'], 'str', [1]]],
        ['2026-12-02', 5000, null], ['2026-12-03', Infinity, [[1, 1e9, -3]]],
      ],
    });
    assert.deepEqual([...m.keys()].sort(), ['2026-12-01', '2026-12-02', '2026-12-03']);
    assert.equal(m.get('2026-12-01')!.steps, null);
    assert.deepEqual(m.get('2026-12-01')!.sessions.map((s) => [s.intensity, s.durationMinutes]), [['fast-walk', 25]]);
    assert.equal(m.get('2026-12-02')!.steps, 5000);
    assert.equal(m.get('2026-12-03')!.steps, null);
    for (const junk of [null, undefined, 5, 'x', {}, { days: 'x' }, { days: { 0: 1 } }]) assert.equal(decodeStepsHistory(junk).size, 0);
    // bounded work on a huge payload
    assert.ok(decodeStepsHistory({ days: Array.from({ length: 5000 }, (_, i) => [`2026-01-${String((i % 28) + 1).padStart(2, '0')}`, i, []]) }).size <= STEPS_HISTORY_MAX_DAYS + 5);
  });

  it('clamps the requested days', () => {
    assert.equal(clampHistoryDays('30'), 30);
    assert.equal(clampHistoryDays(0), 1);
    assert.equal(clampHistoryDays(-5), 1);
    assert.equal(clampHistoryDays(9999), STEPS_HISTORY_MAX_DAYS);
    assert.equal(clampHistoryDays('abc'), 30);
    assert.equal(clampHistoryDays(null), 30, 'absent query param must mean the default, not 1 day');
    assert.equal(clampHistoryDays(''), 30);
    assert.equal(clampHistoryDays('  '), 30);
    assert.equal(clampHistoryDays(undefined), 30);
    assert.equal(clampHistoryDays('7.6'), 8);
  });
});

describe('merge local logs with fetched history', () => {
  const remote = decodeStepsHistory({ days: [['2026-12-01', 7000, [[1, 40, 4]]], ['2026-11-20', 3000, []]] });

  it('local wins over remote; remote fills days the client does not hold', () => {
    const local = { '2026-12-01': { steps: 9000, cardioLog: cardio(['slow-run', 20]) } };
    const [a, b, c] = mergeStepsDays(['2026-12-01', '2026-11-20', '2026-11-10'], local as never, remote);
    assert.equal(a.steps, 9000);
    assert.deepEqual(a.sessions.map((s) => s.intensity), ['slow-run']);
    assert.equal(b.steps, 3000);
    assert.deepEqual(c, { date: '2026-11-10', steps: null, sessions: [], minutes: 0, km: 0 });
  });

  it('a local day without steps / cardioLog falls back to the remote values; an explicit empty cardioLog does not', () => {
    const noSteps = mergeStepsDays(['2026-12-01'], { '2026-12-01': { waterCups: 2 } } as never, remote)[0];
    assert.equal(noSteps.steps, 7000);
    assert.equal(noSteps.sessions.length, 1);
    const removed = mergeStepsDays(['2026-12-01'], { '2026-12-01': { steps: 7000, cardioLog: buildCardioLog([]) } } as never, remote)[0];
    assert.equal(removed.sessions.length, 0, 'the user removed the walk locally: remote must not resurrect it');
  });

  it('inside the locally held window the local state is authoritative: no stale remote walk/steps resurrected', () => {
    // remote still remembers a walk + steps that the user has since removed locally (key deleted by a null patch)
    const staleRemote = decodeStepsHistory({ days: [['2026-12-01', 7000, [[1, 40, 4]]], ['2026-12-02', 5000, [[0, 20, 0]]]] });
    const local = { '2026-12-01': { waterCups: 1 } }; // log exists, steps + cardioLog cleared
    const [a, b] = mergeStepsDays(['2026-12-01', '2026-12-02'], local as never, staleRemote, '2026-11-18');
    assert.equal(a.steps, null, 'cleared steps stay cleared inside the window');
    assert.equal(a.sessions.length, 0, 'removed walk stays removed');
    assert.equal(b.steps, null, 'a day with no local log inside the window is empty, not remote');
    // days OLDER than the cutoff still come from remote
    const [old] = mergeStepsDays(['2026-11-10'], {}, decodeStepsHistory({ days: [['2026-11-10', 123, []]] }), '2026-11-18');
    assert.equal(old.steps, 123);
    // without a boundary the previous precedence rules apply
    assert.equal(mergeStepsDays(['2026-12-01'], local as never, staleRemote)[0].steps, 7000);
  });

  it('works with no remote and no local data', () => {
    const [d] = mergeStepsDays(['2026-12-01'], undefined, null);
    assert.equal(d.steps, null);
    assert.equal(d.sessions.length, 0);
  });
});

describe('windows', () => {
  it('week/month windows are contiguous, end `offset` periods before today and have the right length', () => {
    const w0 = windowDates('2026-12-02', 7, 0);
    assert.equal(w0.to, '2026-12-02');
    assert.equal(w0.from, '2026-11-26');
    assert.equal(w0.dates.length, 7);
    const w1 = windowDates('2026-12-02', 7, 1);
    assert.equal(w1.to, '2026-11-25');
    assert.equal(windowDates('2026-12-02', 30, 0).dates.length, 30);
    assert.equal(windowDates('2026-12-02', 30, 1).to, '2026-11-02');
    const dates = windowDates('2026-03-01', 30, 0).dates; // crosses a month and a leap-free February
    for (let i = 1; i < dates.length; i++) assert.ok(dates[i] > dates[i - 1]);
  });

  it('the oldest reachable window stays inside the 92 days the endpoint can serve', () => {
    for (const days of [7, 30]) {
      const off = maxPeriodOffset(days);
      const w = windowDates('2026-12-02', days, off);
      const oldestAllowed = windowDates('2026-12-02', STEPS_HISTORY_MAX_DAYS, 0).from;
      assert.ok(w.from >= oldestAllowed, `${days}d offset ${off}: ${w.from} < ${oldestAllowed}`);
      // and one more period back would not fit
      assert.ok(windowDates('2026-12-02', days, off + 1).from < oldestAllowed);
    }
    assert.equal(maxPeriodOffset(7), 12);
    assert.equal(maxPeriodOffset(30), 2);
  });
});

describe('needsOlderDays (when the chart may fetch)', () => {
  it('never fetches when the server says there is nothing older', () => {
    assert.equal(needsOlderDays('2026-01-01', false, '2026-11-18', '2026-11-18'), false);
  });
  it('uses the server cutoff: window starting before it needs older days, starting on/after it does not', () => {
    assert.equal(needsOlderDays('2026-11-17', true, '2026-11-18', '2026-11-18'), true);
    assert.equal(needsOlderDays('2026-11-18', true, '2026-11-18', '2026-11-18'), false);
    assert.equal(needsOlderDays('2026-11-26', true, '2026-11-18', '2026-11-18'), false);
  });
  it('a preserved old local date (pending AI job 40 days ago) is not mistaken for coverage', () => {
    // earliest local log is far in the past, but the server window still starts at the cutoff
    assert.equal(needsOlderDays('2026-11-05', true, '2026-11-18', '2026-10-20'), true);
  });
  it('a sparse window (only today logged) does not trigger a fetch for a week that is inside the cutoff', () => {
    assert.equal(needsOlderDays('2026-11-26', true, '2026-11-18', '2026-12-02'), false);
  });
  it('falls back to the earliest local log when no cutoff is known, and fetches when nothing is known', () => {
    assert.equal(needsOlderDays('2026-11-01', true, undefined, '2026-11-18'), true);
    assert.equal(needsOlderDays('2026-11-20', true, '', '2026-11-18'), false);
    assert.equal(needsOlderDays('2026-11-20', true, undefined, ''), true);
  });
});

describe('summary and axis', () => {
  const days = mergeStepsDays(
    ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'],
    {
      '2026-12-01': { steps: 10000, cardioLog: cardio(['fast-walk', 30, 3.2]) },
      '2026-12-02': { steps: 4000 },
      '2026-12-03': { steps: 8000, cardioLog: cardio(['slow-run', 20, 2.5], ['slow-walk', 15]) },
      '2026-12-04': { cardioLog: cardio(['fast-walk', 10]) }, // walk but no steps
    } as never,
    null
  );

  it('counts days, goal hits, cardio totals and the walk-vs-other averages', () => {
    const s = summarizeSteps(days, 8000);
    assert.equal(s.daysWithSteps, 3);
    assert.equal(s.totalSteps, 22000);
    assert.equal(s.avgSteps, 7333);
    assert.equal(s.daysReachedTarget, 2);
    assert.deepEqual(s.bestDay, { date: '2026-12-01', steps: 10000 });
    assert.equal(s.cardioDays, 3);
    assert.equal(s.cardioMinutes, 75);
    assert.equal(s.cardioKm, 5.7);
    assert.equal(s.avgOnCardioDays, 9000);
    assert.equal(s.avgOnOtherDays, 4000);
  });

  it('is safe on empty input and a zero target', () => {
    const s = summarizeSteps([], 0);
    assert.equal(s.avgSteps, 0);
    assert.equal(s.bestDay, null);
    assert.equal(s.avgOnCardioDays, null);
    assert.equal(summarizeSteps(days, 0).daysReachedTarget, 0);
  });

  it('axis: nice ceiling, <= 6 ticks including 0, covers the data, and does not waste more than a step of headroom', () => {
    for (const v of [0, NaN, -5, 1, 999, 4321, 8800, 12345, 19999, 30001, 99999, 250000]) {
      const a = stepsAxis(v);
      assert.ok(a.ticks.length >= 2 && a.ticks.length <= 6, `${v}: ${a.ticks.length} ticks`);
      assert.equal(a.ticks[0], 0);
      assert.equal(a.ticks[a.ticks.length - 1], a.max);
      if (Number.isFinite(v) && v > 0) {
        assert.ok(a.max >= v);
        assert.ok(a.max - v < a.ticks[1], `${v}: headroom ${a.max - v} >= one step ${a.ticks[1]}`);
      }
    }
    assert.deepEqual(stepsAxis(8800).ticks, [0, 2000, 4000, 6000, 8000, 10000]);
    assert.deepEqual(stepsAxis(11000).ticks, [0, 2500, 5000, 7500, 10000, 12500]);
  });

  it('earliestLogDate ignores non-dates', () => {
    assert.equal(earliestLogDate({ '2026-12-03': 1, '2026-11-01': 1, __profile_meta: 1, x: 1 }), '2026-11-01');
    assert.equal(earliestLogDate(undefined), '');
    assert.equal(earliestLogDate({}), '');
  });
});

describe('fuzz: build -> decode -> merge -> summarize never throws on hostile logs', () => {
  it('survives 3000 random log maps', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const junk = [NaN, Infinity, -1, 0, 1e9, 'x', null, undefined, {}, [], 5000, '7000'];
    for (let i = 0; i < 3000; i++) {
      const logs: Record<string, unknown> = {};
      for (let k = 0; k < Math.floor(rnd() * 8); k++) {
        const key = rnd() < 0.8 ? `2026-12-${String(1 + Math.floor(rnd() * 28)).padStart(2, '0')}` : 'zzz';
        logs[key] = rnd() < 0.1 ? junk[Math.floor(rnd() * junk.length)] : {
          steps: junk[Math.floor(rnd() * junk.length)],
          cardioLog: rnd() < 0.5 ? undefined : { completed: rnd() < 0.5, durationMinutes: junk[Math.floor(rnd() * junk.length)], sessions: rnd() < 0.5 ? undefined : Array.from({ length: Math.floor(rnd() * 9) }, () => ({ intensity: CARDIO_INTENSITIES[Math.floor(rnd() * 6)], durationMinutes: junk[Math.floor(rnd() * junk.length)] })) },
        };
      }
      const wire = buildStepsHistory(logs as never, '2026-12-01', '2026-12-28');
      JSON.parse(JSON.stringify(wire));
      const remote = decodeStepsHistory({ days: wire });
      const merged = mergeStepsDays(windowDates('2026-12-28', 30, 0).dates, logs as never, remote);
      const s = summarizeSteps(merged, 8000);
      assert.ok(Number.isFinite(s.avgSteps) && Number.isFinite(s.cardioKm));
      for (const d of merged) assert.ok(d.sessions.length <= MAX_CARDIO_SESSIONS_PER_DAY);
    }
  });
});

describe('client loader (cache, de-dup, failures)', () => {
  beforeEach(() => clearStepsHistoryCache());
  const okRes = (days: unknown[] = [['2026-12-01', 100, []]]) => ({ ok: true, status: 200, json: async () => ({ days }) });

  it('caches within the TTL, refetches after it, and forces on demand', async () => {
    let calls = 0;
    let t = 1000;
    const fetchImpl = async () => (calls++, okRes());
    const o = { fetchImpl, now: () => t };
    await loadStepsHistory(undefined, o);
    await loadStepsHistory(undefined, o);
    assert.equal(calls, 1);
    t += STEPS_HISTORY_TTL_MS + 1;
    await loadStepsHistory(undefined, o);
    assert.equal(calls, 2);
    await loadStepsHistory(undefined, { ...o, force: true });
    assert.equal(calls, 3);
  });

  it('de-duplicates concurrent calls and keys the cache per trainee', async () => {
    let calls = 0;
    const urls: string[] = [];
    const fetchImpl = async (u: string) => (calls++, urls.push(u), okRes());
    await Promise.all([loadStepsHistory('t1', { fetchImpl }), loadStepsHistory('t1', { fetchImpl }), loadStepsHistory('t1', { fetchImpl })]);
    assert.equal(calls, 1);
    await loadStepsHistory('t 2/x', { fetchImpl });
    assert.equal(calls, 2);
    assert.match(urls[0], /^\/api\/steps\/history\?days=92&traineeId=t1$/);
    assert.match(urls[1], /traineeId=t%202%2Fx$/);
    await loadStepsHistory(undefined, { fetchImpl });
    assert.ok(!urls[2].includes('traineeId'));
  });

  it('keys the cache by identity: two users with no traineeId param never share an entry', async () => {
    let calls = 0;
    const fetchImpl = async () => (calls++, okRes([['2026-12-01', calls * 1000, []]]));
    const a = await loadStepsHistory(undefined, { cacheKey: 'trainee-A', fetchImpl });
    const b = await loadStepsHistory(undefined, { cacheKey: 'trainee-B', fetchImpl });
    assert.equal(calls, 2, 'B must not be served A\'s cached history');
    assert.equal(a.get('2026-12-01')!.steps, 1000);
    assert.equal(b.get('2026-12-01')!.steps, 2000);
    await loadStepsHistory(undefined, { cacheKey: 'trainee-A', fetchImpl });
    assert.equal(calls, 2, 'same identity still hits the cache');
    clearStepsHistoryCache();
    await loadStepsHistory(undefined, { cacheKey: 'trainee-A', fetchImpl });
    assert.equal(calls, 3, 'clearing (logout) drops every entry');
  });

  it('asks the browser not to use its HTTP cache', async () => {
    let init: unknown;
    await loadStepsHistory('t', { fetchImpl: async (_u, i) => ((init = i), okRes()) });
    assert.deepEqual(init, { credentials: 'same-origin', cache: 'no-store' });
  });

  it('never caches a failure and rejects on non-OK / network errors', async () => {
    let calls = 0;
    const bad = async () => (calls++, { ok: false, status: 503, json: async () => ({}) });
    await assert.rejects(loadStepsHistory('t', { fetchImpl: bad }), /503/);
    await assert.rejects(loadStepsHistory('t', { fetchImpl: async () => { calls++; throw new Error('offline'); } }), /offline/);
    assert.equal(calls, 2, 'each attempt hit the network');
    const m = await loadStepsHistory('t', { fetchImpl: async () => okRes() });
    assert.equal(m.get('2026-12-01')?.steps, 100);
  });
});
