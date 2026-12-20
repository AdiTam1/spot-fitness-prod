/** FOT: the inbox history goes out only when it changed, and the coach roster carries only the latest few. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeHydratedTraineeFieldsForRoster,
  pushHistorySignature,
  ROSTER_PUSH_HISTORY_KEEP,
  sanitizeTraineeForRosterList,
} from '@/lib/traineeSanitize';
import type { TraineeProfile, TraineePushHistoryEntry } from '@/types/nutrition';

const entries = (n: number): TraineePushHistoryEntry[] =>
  Array.from({ length: n }, (_, i) => ({ id: `p${i}`, title: 't', body: 'גוף ההודעה', sentAt: '2026-12-20T10:00:00Z' }));
const trainee = (extra: Partial<TraineeProfile>): TraineeProfile =>
  ({ id: 'tr1', name: 'T', logs: {}, ...extra }) as TraineeProfile;

describe('push history sync', () => {
  it('the signature changes with a new entry or a read mark, and is empty for no history', () => {
    const h = entries(3);
    assert.equal(pushHistorySignature([]), '');
    assert.equal(pushHistorySignature(undefined), '');
    assert.equal(pushHistorySignature(h), pushHistorySignature(entries(3)));
    assert.notEqual(pushHistorySignature(h), pushHistorySignature(entries(4)));
    assert.notEqual(pushHistorySignature(h), pushHistorySignature([{ ...h[0], readAt: 'x' }, h[1], h[2]]));
  });

  it('a sync without pushHistory keeps the copy the client holds for the same signature only', () => {
    const held = entries(5);
    const sig = pushHistorySignature(held);
    const prev = [trainee({ pushHistory: held, pushHistorySig: sig })];
    const [kept] = mergeHydratedTraineeFieldsForRoster([trainee({ pushHistorySig: sig })], prev);
    assert.equal(kept.pushHistory, held);
    // a different signature without the field: nothing stale is kept
    const [other] = mergeHydratedTraineeFieldsForRoster([trainee({ pushHistorySig: 'other' })], prev);
    assert.equal(other.pushHistory, undefined);
    // a sync that does send it wins
    const fresh = entries(2);
    const [sent] = mergeHydratedTraineeFieldsForRoster([trainee({ pushHistory: fresh, pushHistorySig: sig })], prev);
    assert.equal(sent.pushHistory, fresh);
  });

  it('the coach roster carries only the latest entries', () => {
    const out = sanitizeTraineeForRosterList(trainee({ pushHistory: entries(60) }));
    assert.equal(out.pushHistory?.length, ROSTER_PUSH_HISTORY_KEEP);
    assert.equal(out.pushHistory?.[0].id, 'p0');
  });
});
