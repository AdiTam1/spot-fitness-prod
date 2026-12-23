/** Own-device staleness must not depend on device clocks (an edit from a device whose clock is behind still counts). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isStaleAgainstOwnOtherDevice } from '@/lib/mealHistoryMerge';
import type { MealHistoryEntry } from '@/types/nutrition';

const ev = (id: string, deviceId: string, timestamp: string): MealHistoryEntry =>
  ({ id, kind: 'manual_add', actorRole: 'trainee', actorId: 'u1', actorName: 'U', deviceId, timestamp }) as MealHistoryEntry;

describe('isStaleAgainstOwnOtherDevice', () => {
  // C edited at 10:00 (seen by B). A edited later, but A's clock is two days behind.
  const c = ev('c1', 'devC', '2026-12-20T10:00:00.000Z');
  const a = ev('a1', 'devA', '2026-12-18T10:30:00.000Z');
  const server = [c, a];

  it('an unseen edit from a device with a slow clock still makes the save stale', () => {
    assert.equal(isStaleAgainstOwnOtherDevice(server, 'c1', [c], 'u1', 'devB'), true);
  });

  it('a client that saw both edits is not stale', () => {
    assert.equal(isStaleAgainstOwnOtherDevice(server, 'c1', [c, a], 'u1', 'devB'), false);
  });

  it("the device's own edits and other users' edits never count; a legacy client is never blocked", () => {
    const own = ev('b1', 'devB', '2026-12-20T11:00:00.000Z');
    const coach = { ...ev('k1', '', '2026-12-20T12:00:00.000Z'), actorRole: 'coach', actorId: 'coach1' } as MealHistoryEntry;
    assert.equal(isStaleAgainstOwnOtherDevice([own, coach], '', [], 'u1', 'devB'), false);
    assert.equal(isStaleAgainstOwnOtherDevice(server, undefined, [c], 'u1', 'devB'), false);
  });
});
