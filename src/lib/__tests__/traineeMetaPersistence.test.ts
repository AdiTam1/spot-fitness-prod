/**
 * Supabase persistence of the DB idempotency keys. The trainee row stores profile fields
 * inside logs.__profile_meta; a field missing from pack/map is silently dropped on every save.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mapRowToTrainee, packTraineeLogsWithMeta } from '../supabase';
import type { TraineeProfile } from '../../types/nutrition';

const roundTrip = (t: Partial<TraineeProfile>): TraineeProfile => {
  const full = { id: 'trainee-x', name: 'X', logs: {}, ...t } as TraineeProfile;
  return mapRowToTrainee({ id: full.id, name: full.name, logs: packTraineeLogsWithMeta(full) });
};

describe('trainee idempotency keys survive a Supabase save/load round trip', () => {
  it('recentIdempotencyKeys (offline outbox) persist', () => {
    const keys = [{ key: 'u:patch-day-metrics:ob-1', action: 'patch-day-metrics', at: '2026-12-07T10:00:00.000Z' }];
    assert.deepEqual(roundTrip({ recentIdempotencyKeys: keys }).recentIdempotencyKeys, keys);
  });
  it('a row without the field still loads (backward compatible)', () => {
    const t = roundTrip({});
    assert.ok(!t.recentIdempotencyKeys || t.recentIdempotencyKeys.length === 0);
  });
});
