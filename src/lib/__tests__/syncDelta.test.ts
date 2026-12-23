import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as sd from '../syncDelta';
import {
  claimableHashes,
  diffSections,
  encodeSyncManifest,
  hashSections,
  memoAfterApply,
  parseSyncManifest,
  rebuildFromPartial,
  sectionHash,
  traineeSyncSections,
} from '@/lib/syncDelta';
import type { TraineeProfile } from '@/types/nutrition';

const day = (n: number) => ({ date: `2026-12-${n}`, dayType: 'workout', waterCups: n, waterGoal: 12, meals: {} });
const self = () =>
  ({ id: 't1', name: 'א', savedMeals: [{ id: 's1', title: 'x' }], logs: { '2026-12-19': day(19), '2026-12-20': day(20) } }) as unknown as TraineeProfile;

describe('syncDelta (H60)', () => {
  it('hashes are stable and change with the content', () => {
    assert.equal(sectionHash({ a: 1 }), sectionHash({ a: 1 }));
    assert.notEqual(sectionHash({ a: 1 }), sectionHash({ a: 2 }));
    assert.match(sectionHash('x'), /^[0-9a-z]{12}$/);
  });

  it('sections: one per day, per top-level field, per shared list', () => {
    const keys = [...traineeSyncSections(self(), { globalCustomFoods: [] }).keys()].sort();
    assert.deepEqual(keys, ['@globalCustomFoods', 'L:2026-12-19', 'L:2026-12-20', 'T:id', 'T:name', 'T:savedMeals']);
  });

  it('manifest round-trips and rejects anything malformed', () => {
    const m = encodeSyncManifest('w14', { 'L:2026-12-20': 'abc123def456', 'T:savedMeals': 'zzzzzz1' });
    const p = parseSyncManifest(m)!;
    assert.equal(p.windowScope, 'w14');
    assert.equal(p.hashes.get('T:savedMeals'), 'zzzzzz1');
    assert.equal(parseSyncManifest('v1|w14|')!.hashes.size, 0);
    for (const bad of ['', 'v0|w14|', 'v1|w14', 'v1|w14|T:a~', 'v1|w14|X:a~abcdef', 'v1|w 14|', 'v1|w14|L:2026-1-1~abcdef', 'x'.repeat(9000)]) {
      assert.equal(parseSyncManifest(bad), null, bad.slice(0, 30));
    }
  });

  it('diff sends what differs or was not claimed', () => {
    const sec = traineeSyncSections(self(), {});
    const hashes = hashSections(sec);
    const claimed = new Map(Object.entries(hashes));
    claimed.set('L:2026-12-20', 'stale0hash00');
    claimed.delete('T:name');
    assert.deepEqual(Object.keys(diffSections(sec, hashes, claimed)).sort(), ['L:2026-12-20', 'T:name']);
  });

  it('a section edited locally is not claimed; rebuild = full answer', () => {
    const server1 = self();
    const hashes1 = hashSections(traineeSyncSections(server1, {}));
    const local = server1; // the client applied the answer as is
    const memo = memoAfterApply(hashes1, local, {});
    // the user edits day 19 locally (a new object): it must not be claimed
    const edited = { ...local, logs: { ...local.logs, '2026-12-19': { ...local.logs['2026-12-19'], waterCups: 99 } } } as TraineeProfile;
    const claims = claimableHashes(memo, edited, {});
    assert.equal(claims['L:2026-12-19'], undefined);
    assert.equal(claims['L:2026-12-20'], hashes1['L:2026-12-20']);

    // the server meanwhile has day 20 changed and a new day 21
    const server2 = { ...server1, logs: { ...server1.logs, '2026-12-20': day(30), '2026-12-21': day(21) } } as unknown as TraineeProfile;
    const sec2 = traineeSyncSections(server2, {});
    const hashes2 = hashSections(sec2);
    const changed = diffSections(sec2, hashes2, new Map(Object.entries(claims)));
    assert.deepEqual(Object.keys(changed).sort(), ['L:2026-12-19', 'L:2026-12-20', 'L:2026-12-21']);
    const rebuilt = rebuildFromPartial({ partial: true, sectionHashes: hashes2, changed }, edited, {})!;
    assert.deepEqual(rebuilt.trainee, server2, 'the local edit is replaced by the server day, like a full answer');
  });

  it('rebuild fails (full fetch) when a claimed section is gone locally', () => {
    const s = self();
    const hashes = hashSections(traineeSyncSections(s, {}));
    assert.equal(rebuildFromPartial({ partial: true, sectionHashes: hashes, changed: {} }, { ...s, savedMeals: undefined } as TraineeProfile, {}), null);
    assert.equal(rebuildFromPartial({ partial: true, sectionHashes: hashes, changed: {} }, undefined, {}), null);
  });
});

describe('roster sections', () => {
  const tr = (id: string, logs: Record<string, unknown> = {}) => ({ id, name: id, logs }) as unknown as TraineeProfile;

  it('splits the previewed trainee into meta, recent days and older days; rebuilds it in roster order', () => {
    const oldBefore = sd.rosterOldBefore('2026-12-20');
    assert.equal(oldBefore, '2026-11-29');
    const p = tr('p1', { '2026-12-19': { a: 1 }, '2026-11-01': { b: 2 }, '2026-10-01': { c: 3 } });
    const list = [tr('a1'), p, tr('b1')];
    const sections = sd.rosterSyncSections(list, 'p1', { templates: [1] }, oldBefore)!;
    assert.deepEqual([...sections.keys()], [`R:${sd.idHash('a1')}`, 'P:meta', 'P:2026-12-19', 'P:old', `R:${sd.idHash('b1')}`, '@templates']);
    assert.deepEqual(sections.get('P:old'), { '2026-11-01': { b: 2 }, '2026-10-01': { c: 3 } });
    const hashes = sd.hashSections(sections);
    const rebuilt = sd.rebuildRosterFromPartial({ partial: true, sectionHashes: hashes, changed: Object.fromEntries(sections) }, new Map())!;
    assert.deepEqual(rebuilt.trainees, list);
    assert.deepEqual(rebuilt.shared, { templates: [1] });
  });

  it('two roster ids with the same short hash: no sections (full answer)', () => {
    const a = tr('dup');
    assert.equal(sd.rosterSyncSections([a, { ...a }], '', {}, '2026-01-01'), null);
  });

  it('claims stop at the header budget', () => {
    const memo: import('../syncDelta').RosterMemo = new Map();
    for (let i = 0; i < 400; i++) memo.set(`R:${String(i).padStart(8, '0')}`, { hash: 'abcdefabcdef', value: {} });
    const claimed = sd.rosterClaimableHashes(memo);
    assert.ok(Object.keys(claimed).length < 400);
    assert.ok(sd.encodeSyncManifest(sd.ROSTER_SCOPE, claimed).length <= sd.MAX_SYNC_MANIFEST_BYTES);
  });
});
