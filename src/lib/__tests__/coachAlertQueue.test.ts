import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TraineeProfile } from '@/types/nutrition';
import type { DetectedCoachAlertEvent } from '../coachAlertDetector';

const env = process.env as Record<string, string | undefined>;
const T = { id: 'tr1', name: 'Dana' } as unknown as TraineeProfile;
const ev = (text: string, type: DetectedCoachAlertEvent['type'] = 'meals', date = '2026-12-08'): DetectedCoachAlertEvent => ({ type, emoji: 'x', text, date });
const MIN = 60_000;

describe('coach alert batching', () => {
  let q: typeof import('../coachAlertQueue');
  let sent: Array<{ traineeId: string; events: DetectedCoachAlertEvent[] }>;
  let mem: ReturnType<typeof import('../coachAlertQueue').createMemoryBackend>;
  beforeEach(async () => {
    q = await import('../coachAlertQueue');
    sent = [];
    mem = q.createMemoryBackend();
    q.setCoachAlertBackendForTests(mem);
    q.setCoachNotifierForTests(async ({ trainee, events }) => { sent.push({ traineeId: trainee.id, events }); });
    q.setCoachTraineeLoaderForTests(async (id) => ({ id, name: 'Dana' } as unknown as TraineeProfile));
    env.COACH_ALERT_BATCHING = 'true';
  });
  afterEach(() => {
    delete env.COACH_ALERT_BATCHING;
    q.setCoachAlertBackendForTests(null);
    q.setCoachNotifierForTests(null);
    q.setCoachTraineeLoaderForTests(null);
  });

  it('is off by default: alerts go out immediately, nothing is queued', async () => {
    delete env.COACH_ALERT_BATCHING;
    await q.enqueueCoachAlerts({ trainee: T, events: [ev('a')], source: 'app' });
    assert.equal(sent.length, 1);
    assert.equal(mem.size(), 0);
  });

  it('holds app alerts for 3 minutes and agent alerts for 5, then sends one merged push', async () => {
    const t0 = new Date('2026-12-08T10:00:00Z');
    await q.enqueueCoachAlerts({ trainee: T, events: [ev('app meal')], source: 'app', now: t0 });
    await q.enqueueCoachAlerts({ trainee: { id: 'tr2' } as TraineeProfile, events: [ev('agent meal')], source: 'mcp', now: t0 });
    assert.equal(sent.length, 0, 'nothing is sent right away');
    assert.deepEqual(await q.flushDueCoachAlerts({ now: new Date(t0.getTime() + 2 * MIN) }), { claimed: 0, sent: 0 });
    const at3 = await q.flushDueCoachAlerts({ now: new Date(t0.getTime() + 3 * MIN) });
    assert.deepEqual(at3, { claimed: 1, sent: 1 });
    assert.deepEqual(sent.map((s) => s.traineeId), ['tr1']);
    assert.equal((await q.flushDueCoachAlerts({ now: new Date(t0.getTime() + 4 * MIN + 59_000) })).claimed, 0);
    assert.equal((await q.flushDueCoachAlerts({ now: new Date(t0.getTime() + 5 * MIN) })).sent, 1);
    assert.deepEqual(sent.map((s) => s.traineeId), ['tr1', 'tr2']);
    assert.equal((await q.flushDueCoachAlerts({ now: new Date(t0.getTime() + 60 * MIN) })).claimed, 0, 'a sent alert is never sent twice');
  });

  it('merges several saves into one push and the window is fixed from the first event', async () => {
    const t0 = new Date('2026-12-08T10:00:00Z');
    for (let i = 0; i < 4; i++) {
      await q.enqueueCoachAlerts({ trainee: T, events: [ev(`item ${i}`)], source: 'mcp', now: new Date(t0.getTime() + i * MIN) });
    }
    assert.equal(sent.length, 0);
    // due at t0+5, not pushed back by the later events (t0+3 + 5 = t0+8)
    const r = await q.flushDueCoachAlerts({ now: new Date(t0.getTime() + 5 * MIN) });
    assert.equal(r.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].events.length, 3, '2 kept + 1 summary line');
    assert.match(sent[0].events[2].text, /ועוד 2 עדכונים/);
  });

  it('an app save after an agent save pulls the send forward to the shorter wait', async () => {
    const t0 = new Date('2026-12-08T10:00:00Z');
    await q.enqueueCoachAlerts({ trainee: T, events: [ev('by agent')], source: 'mcp', now: t0 });
    await q.enqueueCoachAlerts({ trainee: T, events: [ev('by app', 'weight')], source: 'app', now: new Date(t0.getTime() + 1 * MIN) });
    // agent save due at +5, app save at +1 +3 = +4: the earlier one wins
    assert.equal((await q.flushDueCoachAlerts({ now: new Date(t0.getTime() + 3 * MIN + 59_000) })).claimed, 0);
    assert.equal((await q.flushDueCoachAlerts({ now: new Date(t0.getTime() + 4 * MIN) })).sent, 1);
    assert.equal(sent[0].events.length, 2);
  });

  it('compaction drops exact repeats and keeps different kinds apart', () => {
    const out = q.compactAlertEvents([ev('a'), ev('a'), ev('w', 'water'), ev('b'), ev('c'), ev('d')]);
    assert.deepEqual(out.map((e) => e.type), ['meals', 'meals', 'meals', 'water']);
    assert.equal(out[2].text, 'ועוד 2 עדכונים');
  });

  it('an enqueue that already finds due rows sends them (no minute task needed for stragglers)', async () => {
    const t0 = new Date('2026-12-08T10:00:00Z');
    await q.enqueueCoachAlerts({ trainee: T, events: [ev('old')], source: 'app', now: t0 });
    await q.enqueueCoachAlerts({ trainee: { id: 'tr9' } as TraineeProfile, events: [ev('new')], source: 'app', now: new Date(t0.getTime() + 10 * MIN) });
    assert.deepEqual(sent.map((s) => s.traineeId), ['tr1']);
  });

  it('a broken queue fails open: the alert is sent now instead of lost', async () => {
    q.setCoachAlertBackendForTests({ enqueue: async () => { throw new Error('db down'); }, claimDue: async () => [] });
    await q.enqueueCoachAlerts({ trainee: T, events: [ev('x')], source: 'mcp' });
    assert.equal(sent.length, 1);
  });
});
