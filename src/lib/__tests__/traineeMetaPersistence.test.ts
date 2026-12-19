/**
 * Supabase persistence of idempotency keys. The trainee row stores profile fields inside
 * logs.__profile_meta; a field missing from pack/map is silently dropped on every save.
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
  it('recentMcpIdempotencyKeys (agent writes) persist', () => {
    const keys = [{ key: 'mcp:water:abc12345', action: 'mcp.log_water:500', at: '2026-12-07T10:00:00.000Z' }];
    assert.deepEqual(roundTrip({ recentMcpIdempotencyKeys: keys }).recentMcpIdempotencyKeys, keys);
  });
  it('agentTokens and the master switch persist', () => {
    const agentTokens = [{ id: 'a1', name: 'Claude', hash: 'ab'.repeat(32), scopes: ['water:write' as const], preset: 'water_only' as const, sv: 3, createdAt: '2026-12-07T10:00:00.000Z' }];
    const t = roundTrip({ agentTokens, agentAccessDisabled: true });
    assert.deepEqual(t.agentTokens, agentTokens);
    assert.equal(t.agentAccessDisabled, true);
  });
  it('agentUploads (images waiting for cleanup) persist', () => {
    const agentUploads = [{ path: 'trainees/trainee-x/agent_upload/2026-12-07/img-abcd1234.jpg', at: '2026-12-07T10:00:00.000Z' }];
    assert.deepEqual(roundTrip({ agentUploads }).agentUploads, agentUploads);
  });
  it('targetHistory (dated nutrition targets) persists', () => {
    const targetHistory = [
      { until: '2026-12-01', tol: 10, w: [['slot-b', 'בוקר', 500, 30, 50, 15, '08:00']] as [string, string, number, number, number, number, string?][], at: '2026-12-02T10:00:00.000Z' },
      { until: '2026-12-10', split: true, tol: 12, w: [['slot-b', 'בוקר', 450, 30, 40, 15]] as [string, string, number, number, number, number, string?][], r: [['slot-r', 'מנוחה', 300, 20, 20, 10]] as [string, string, number, number, number, number, string?][] },
    ];
    assert.deepEqual(roundTrip({ targetHistory }).targetHistory, targetHistory);
  });
  it('a row without the fields still loads (backward compatible)', () => {
    const t = roundTrip({});
    assert.ok(!t.recentIdempotencyKeys || t.recentIdempotencyKeys.length === 0);
    assert.ok(!t.recentMcpIdempotencyKeys || t.recentMcpIdempotencyKeys.length === 0);
  });
});
