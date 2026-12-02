import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConflictDialogDetail,
  buildServerConflictDetail,
  diffLite,
  sumLite,
  toLiteItems,
} from '../conflictDetail';
import { buildConflictHistoryEvent, prependHistoryEvent } from '../mealHistory';
import { acquireBackLock, isBackLocked, isBlockedByGate, setBackLocked } from '../backGuard';
import type { LoggedFoodItem, LoggedMealEntry, MealHistoryEntry } from '@/types/nutrition';

const food = (id: string, name: string, grams: number, kcal: number, extra: Record<string, unknown> = {}): LoggedFoodItem =>
  ({ id, name, grams, quantity: 1, unitLabel: 'יח׳', macros: { calories: kcal, protein: 10, carbs: 20, fat: 5 }, ...extra }) as unknown as LoggedFoodItem;
const ev = (id: string, role: 'trainee' | 'coach', kind = 'coach_edit', over: Partial<MealHistoryEntry> = {}): MealHistoryEntry =>
  ({ id, timestamp: '2026-12-02T08:42:00.000Z', timeLabel: '10:42', kind, actorId: 'x', actorName: role === 'coach' ? 'דנה המאמנת' : 'יוסי', actorRole: role, summary: 'המאמן ערך את הארוחה', ...over }) as MealHistoryEntry;

describe('conflict detail', () => {
  it('compacts items for display (no photos/history, rounded macros, capped length)', () => {
    const lite = toLiteItems([food('a', 'אורז', 150.4, 195.6, { photoDataUrl: 'data:...' })]);
    assert.deepEqual(lite[0], { id: 'a', name: 'אורז', grams: 150.4, quantity: 1, unitLabel: 'יח׳', calories: 196, protein: 10, carbs: 20, fat: 5 });
    assert.equal(toLiteItems(Array.from({ length: 200 }, (_, i) => food(`i${i}`, 'x', 1, 1))).length, 60);
    assert.deepEqual(toLiteItems(undefined), []);
  });

  it('diffs two versions by item id with before/after text', () => {
    const base = toLiteItems([food('a', 'אורז', 100, 130), food('b', 'עוף', 100, 165)]);
    const next = toLiteItems([food('a', 'אורז', 200, 260), food('c', 'ברוקולי', 80, 30)]);
    const changes = diffLite(base, next);
    assert.deepEqual(changes.map((c) => [c.name, c.kind]), [['אורז', 'updated'], ['ברוקולי', 'added'], ['עוף', 'removed']]);
    assert.ok(changes[0].prevSummary && changes[0].summary !== changes[0].prevSummary);
  });

  it('the server detail lists only the OTHER side\'s unseen content events, newest first, with per-item changes', () => {
    const stored = {
      mealSlotId: 'm', items: [food('c', 'עוף', 100, 165)], mealTime: '08:30', updatedAt: '10:42',
      history: [
        ev('e3', 'coach', 'coach_edit', { itemChanges: [{ itemId: 'c', name: 'עוף', changeKind: 'added', summary: '100g · 165 קק״ל' }] }),
        ev('e2', 'trainee', 'manual_edit'),
        ev('f1', 'coach', 'ai_failed'),
        ev('d1', 'coach', 'conflict_discard'),
        ev('e1', 'coach', 'coach_feedback'),
      ],
    } as unknown as LoggedMealEntry;
    const forTrainee = buildServerConflictDetail(stored, [ev('e1', 'coach', 'coach_feedback')], 'trainee');
    assert.deepEqual(forTrainee.events.map((e) => e.id), ['e3'], 'seen events, own events, failed AI and set-aside versions are left out');
    assert.equal(forTrainee.events[0].changes[0].name, 'עוף');
    assert.equal(forTrainee.mealTime, '08:30');
    assert.deepEqual(forTrainee.items.map((i) => i.name), ['עוף']);
    const forCoach = buildServerConflictDetail(stored, [], 'coach');
    assert.deepEqual(forCoach.events.map((e) => e.id), ['e2']);
    assert.deepEqual(buildServerConflictDetail(undefined, undefined, 'trainee'), { mealTime: undefined, items: [], updatedAt: undefined, events: [] });
  });

  it('combines the server answer with the local versions and computes both sides\' changes against the starting point', () => {
    const base = { items: [food('a', 'אורז', 100, 130)], mealTime: '08:00' };
    const detail = buildConflictDialogDetail({
      mealName: 'ארוחת בוקר', date: '2026-12-02', baseMeal: base,
      mineItems: [food('a', 'אורז', 100, 130), food('b', 'תפוח', 80, 50)], mineMealTime: '08:00', mineEditedAt: '2026-12-02T08:50:00.000Z',
      server: { items: toLiteItems([food('c', 'עוף', 100, 165)]), mealTime: '08:30', updatedAt: '10:42', events: [] },
    });
    assert.deepEqual(detail.mineChanges.map((c) => [c.name, c.kind]), [['תפוח', 'added']]);
    assert.deepEqual(detail.theirsChanges.map((c) => [c.name, c.kind]), [['עוף', 'added'], ['אורז', 'removed']]);
    assert.equal(detail.base?.items.length, 1);
    assert.equal(detail.theirs.mealTime, '08:30');
    // queued items only have the stored lite base
    const fromQueue = buildConflictDialogDetail({
      date: '2026-12-02', baseLite: { items: toLiteItems(base.items) }, mineItems: toLiteItems([food('b', 'תפוח', 80, 50)]), server: null,
    });
    assert.equal(fromQueue.mine.items.length, 1);
    assert.equal(fromQueue.theirs.items.length, 0);
    const unknownBase = buildConflictDialogDetail({ date: '2026-12-02', mineItems: [food('b', 'תפוח', 80, 50)] });
    assert.equal(unknownBase.base, undefined);
    assert.deepEqual(unknownBase.mineChanges, []);
  });

  it('sums a version', () => {
    assert.deepEqual(sumLite(toLiteItems([food('a', 'a', 1, 100), food('b', 'b', 1, 55)])), { calories: 155, protein: 20, carbs: 40, fat: 10 });
  });
});

describe('conflict history event (the version that was not chosen)', () => {
  it('stores the set-aside version as a restorable snapshot with an explanatory summary, per direction', () => {
    const items = [food('a', 'אורז', 100, 130), food('b', 'עוף', 100, 165)];
    const override = buildConflictHistoryEvent({
      kind: 'conflict_override', nowIso: '2026-12-02T09:00:00.000Z', actor: { id: 't', name: 'יוסי', role: 'trainee' },
      discardedItems: items, discardedMealTime: '08:30',
    });
    assert.equal(override.kind, 'conflict_override');
    assert.equal(override.itemsSnapshot?.length, 2);
    assert.equal(override.mealTimeSnapshot, '08:30');
    assert.ok(override.summary.includes('המאמן') && override.summary.includes('295 קק"ל') && override.summary.includes('2 פריטים'));
    const discard = buildConflictHistoryEvent({
      kind: 'conflict_discard', nowIso: '2026-12-02T09:00:00.000Z', actor: { id: 'c', name: 'דנה', role: 'coach' }, discardedItems: items,
    });
    assert.ok(discard.summary.includes('המתאמן'));
    assert.equal(discard.mealTimeSnapshot, '', 'no time stored as "" so a rollback clears it');
    assert.equal(discard.actorRole, 'coach');
  });

  it('is capped like every history write', () => {
    const many = Array.from({ length: 45 }, (_, i) => ev(`h${i}`, 'trainee', 'manual_edit'));
    const out = prependHistoryEvent(many, ev('new', 'coach'));
    assert.equal(out.length, 45);
    assert.equal(out[0].id, 'new');
  });
});

describe('back lock owners', () => {
  it('dialogs and the forced-update gate never release each other\'s lock', () => {
    assert.equal(isBackLocked(), false);
    const release = acquireBackLock();
    assert.equal(isBackLocked(), true);
    setBackLocked(true);
    assert.equal(isBlockedByGate(), true);
    release();
    release(); // idempotent
    assert.equal(isBackLocked(), true, 'the gate still holds it');
    setBackLocked(false);
    assert.equal(isBackLocked(), false);
    setBackLocked(true);
    const release2 = acquireBackLock();
    setBackLocked(false);
    assert.equal(isBackLocked(), true, 'the dialog still holds it');
    release2();
    assert.equal(isBackLocked(), false);
  });
});

describe('review findings: detail', () => {
  it('changes carry the item id (items can share a name) and the server detail carries the coach feedback', () => {
    const changes = diffLite(toLiteItems([food('a', 'אורז', 100, 130), food('b', 'אורז', 50, 65)]), toLiteItems([food('a', 'אורז', 200, 260), food('b', 'אורז', 50, 65)]));
    assert.deepEqual(changes.map((c) => [c.id, c.kind]), [['a', 'updated']]);
    const stored = { mealSlotId: 'm', items: [], coachFeedback: '  תוסיף חלבון  ', coachFeedbackAuthor: 'דנה', coachFeedbackAt: '10:42', history: [] } as unknown as LoggedMealEntry;
    assert.deepEqual(buildServerConflictDetail(stored, [], 'trainee').feedback, { text: 'תוסיף חלבון', author: 'דנה', at: '10:42' });
    assert.equal(buildServerConflictDetail({ ...stored, coachFeedback: '  ' } as LoggedMealEntry, [], 'trainee').feedback, undefined);
  });
});
