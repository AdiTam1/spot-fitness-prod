import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendOverrideEvents, decideStaleMeal, reconcileIncomingLogs } from '../staleLogsGuard';
import type { DailyLog, LoggedFoodItem, LoggedMealEntry, MealHistoryEntry } from '@/types/nutrition';

const food = (id: string, name: string, kcal = 100): LoggedFoodItem =>
  ({ id, name, grams: 100, quantity: 1, unitLabel: 'g', macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 } }) as unknown as LoggedFoodItem;
const ev = (id: string, ts: string, role: 'trainee' | 'coach', items?: LoggedFoodItem[], kind = 'manual_edit', mealTime?: string): MealHistoryEntry =>
  ({ id, timestamp: ts, timeLabel: '', kind, actorId: 'x', actorName: 'x', actorRole: role, summary: '', ...(items ? { itemsSnapshot: items } : {}), ...(mealTime !== undefined ? { mealTimeSnapshot: mealTime } : {}) }) as MealHistoryEntry;
const meal = (items: LoggedFoodItem[], history?: MealHistoryEntry[], mealTime?: string): LoggedMealEntry =>
  ({ mealSlotId: 'm', items, mealTime, history, updatedAt: '' }) as LoggedMealEntry;

const rice = [food('a', 'אורז', 200)];
const chicken = [food('c', 'עוף', 300)];
const clientHist = [ev('t1', '2026-12-01T08:00:00Z', 'trainee', rice, 'manual_add', '')];
const storedAfterCoach = meal(chicken, [ev('c1', '2026-12-01T09:00:00Z', 'coach', chicken, 'coach_edit', ''), ...clientHist]);

describe('stale profile-level saves', () => {
  it('a meal the client never touched but holds in an older version keeps the stored one', () => {
    assert.equal(decideStaleMeal(storedAfterCoach, meal(rice, clientHist)), 'keep_stored');
  });

  it('a meal the client changed on top of an older version is accepted, and the replaced version is snapshotted', () => {
    assert.equal(decideStaleMeal(storedAfterCoach, meal([...rice, food('b', 'תפוח', 80)], clientHist)), 'accept_and_snapshot');
    // without any known version the client cannot be proven untouched: accepted, but nothing is lost
    assert.equal(decideStaleMeal(storedAfterCoach, meal(rice, undefined)), 'accept_and_snapshot');
    assert.equal(decideStaleMeal(storedAfterCoach, meal(rice, [ev('t1', '2026-12-01T08:00:00Z', 'trainee')])), 'accept_and_snapshot');
  });

  it('up-to-date clients, identical content, new meals and failed-AI noise are plain accepts', () => {
    assert.equal(decideStaleMeal(storedAfterCoach, meal(chicken, storedAfterCoach.history)), 'accept');
    assert.equal(decideStaleMeal(storedAfterCoach, meal(chicken, clientHist)), 'accept', 'same content');
    assert.equal(decideStaleMeal(undefined, meal(rice, clientHist)), 'accept');
    const onlyFailed = meal(rice, [ev('f1', '2026-12-01T09:00:00Z', 'coach', undefined, 'ai_failed'), ...clientHist]);
    assert.equal(decideStaleMeal({ ...onlyFailed, items: chicken }, meal(rice, clientHist)), 'accept');
  });

  it('a stale meal time counts as a change too', () => {
    assert.equal(decideStaleMeal({ ...storedAfterCoach, mealTime: '09:00' }, meal(rice, clientHist, '07:00')), 'accept_and_snapshot');
  });

  it('reconciles whole days: only stale untouched meals are swapped, other days and fields stay, identities are kept when nothing changes', () => {
    const day = (meals: Record<string, LoggedMealEntry>, waterCups = 0): DailyLog =>
      ({ date: '2026-12-01', dayType: 'workout', waterCups, waterGoal: 12, meals }) as unknown as DailyLog;
    const stored = { '2026-12-01': day({ x: storedAfterCoach, y: meal([food('l', 'לחם')], undefined) }) };
    const incoming = {
      '2026-12-01': day({ x: meal(rice, clientHist), y: meal([food('l', 'לחם'), food('m', 'חמאה')], undefined) }, 5),
      '2026-11-30': day({}),
    };
    const out = reconcileIncomingLogs(stored, incoming);
    assert.equal(out.keptStored, 1);
    assert.deepEqual(out.logs['2026-12-01'].meals.x.items.map((i) => i.name), ['עוף']);
    assert.deepEqual(out.logs['2026-12-01'].meals.y.items.map((i) => i.name), ['לחם', 'חמאה'], 'a new meal of the client is just accepted');
    assert.equal(out.logs['2026-12-01'].waterCups, 5, 'day fields come from the client');
    assert.equal(out.logs['2026-11-30'], incoming['2026-11-30']);
    assert.equal(out.overridden.length, 0, 'y has no newer server events, so nothing needs a snapshot');
  });

  it('adds one restorable snapshot event per replaced version', () => {
    const logs = { '2026-12-01': { date: '2026-12-01', meals: { x: meal([...rice, food('b', 'תפוח', 80)], clientHist) } } } as unknown as Record<string, DailyLog>;
    const out = appendOverrideEvents(logs, [{ date: '2026-12-01', slotId: 'x', stored: storedAfterCoach }], { id: 't', name: 'יוסי', role: 'trainee' }, '2026-12-02T10:00:00.000Z');
    const h = out['2026-12-01'].meals.x.history!;
    assert.equal(h[0].kind, 'conflict_override');
    assert.deepEqual(h[0].itemsSnapshot?.map((i) => i.name), ['עוף']);
    assert.equal(appendOverrideEvents(logs, [], { id: 't', name: 'x', role: 'trainee' }, 'now'), logs);
  });
});
