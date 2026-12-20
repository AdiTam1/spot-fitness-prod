import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { trimTraineeLogsToWindow } from '@/lib/traineeSanitize';
import type { TraineeProfile } from '@/types/nutrition';

describe('olderLogsInfo.oldestDateIso (chunked "load older" stops there)', () => {
  it('is the oldest stored day before the cutoff, or empty', () => {
    const t = { id: 't', logs: { '2026-12-10': {}, '2026-09-02': {}, '2026-11-01': {}, __profile_meta: {} } } as unknown as TraineeProfile;
    const a = trimTraineeLogsToWindow(t, '2026-12-01');
    assert.equal(a.olderLogsInfo.oldestDateIso, '2026-09-02');
    assert.equal(a.olderLogsInfo.olderLogsCount, 2);
    assert.deepEqual(Object.keys(a.trainee.logs).sort(), ['2026-12-10', '__profile_meta']);
    const b = trimTraineeLogsToWindow(t, '2026-01-01');
    assert.equal(b.olderLogsInfo.oldestDateIso, '');
    assert.equal(b.olderLogsInfo.hasOlderLogs, false);
  });
});
