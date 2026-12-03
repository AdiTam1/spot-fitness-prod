import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setBackLocked } from '../backGuard';
import {
  __resetDecisionsForTests,
  __setDecisionEnvForTests,
  answerDecision,
  deferAllDecisions,
  getDecisionSnapshot,
  HIDDEN_DEFER_MS,
  notifyVisibility,
  registerDecisionHost,
  requestDecision,
  subscribeDecisions,
} from '../decisionPrompt';

let visible = true;
let clock = 0;
const timers: Array<{ fn: () => void; at: number; id: number; live: boolean }> = [];
let timerSeq = 0;
const advance = (ms: number) => {
  clock += ms;
  for (const t of timers) {
    if (t.live && t.at <= clock) {
      t.live = false;
      t.fn();
    }
  }
};

const ask = (key = 'k1', editor: 'coach' | 'trainee' = 'coach') => requestDecision({ key, editor, mealLabel: 'ארוחת בוקר' });

beforeEach(() => {
  __resetDecisionsForTests();
  visible = true;
  clock = 1_000;
  timers.length = 0;
  __setDecisionEnvForTests({
    isVisible: () => visible,
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn, at: clock + ms, id: ++timerSeq, live: true };
      timers.push(t);
      return t.id;
    },
    clearTimer: (h) => {
      const t = timers.find((x) => x.id === h);
      if (t) t.live = false;
    },
  });
});
afterEach(() => __resetDecisionsForTests());

describe('decision prompt store', () => {
  it('shows one question at a time, in order, and resolves each with its own answer', async () => {
    registerDecisionHost();
    const a = ask('a');
    const b = ask('b', 'trainee');
    assert.equal(getDecisionSnapshot().current?.key, 'a');
    assert.equal(getDecisionSnapshot().waiting, 1);
    const idA = getDecisionSnapshot().current!.id;
    assert.equal(answerDecision(idA, 'keep_mine'), true);
    assert.equal(await a, 'keep_mine');
    assert.equal(getDecisionSnapshot().current?.key, 'b');
    assert.equal(answerDecision(getDecisionSnapshot().current!.id, 'take_theirs'), true);
    assert.equal(await b, 'take_theirs');
    assert.equal(getDecisionSnapshot().current, null);
  });

  it('the same question asked twice (save path + queue flush) shares one dialog and one answer', async () => {
    registerDecisionHost();
    const first = ask('same');
    const second = ask('same');
    assert.equal(getDecisionSnapshot().waiting, 0);
    answerDecision(getDecisionSnapshot().current!.id, 'keep_mine');
    assert.deepEqual(await Promise.all([first, second]), ['keep_mine', 'keep_mine']);
  });

  it('only the question on screen can be answered, with a valid choice, once', async () => {
    registerDecisionHost();
    const a = ask('a');
    ask('b');
    const idA = getDecisionSnapshot().current!.id;
    assert.equal(answerDecision(idA + 1, 'keep_mine'), false, 'a queued question cannot be answered early');
    assert.equal(answerDecision(idA, 'bogus' as never), false);
    assert.equal(answerDecision(idA, 'take_theirs'), true);
    assert.equal(answerDecision(idA, 'keep_mine'), false, 'a second tap changes nothing');
    assert.equal(await a, 'take_theirs');
  });

  it('nothing is asked while the app is not visible, or when no host can show it: the caller keeps its change queued', async () => {
    assert.equal(await ask('no-host'), 'defer');
    registerDecisionHost();
    visible = false;
    assert.equal(await ask('hidden'), 'defer');
    assert.equal(getDecisionSnapshot().current, null);
  });

  it('a dialog left open while the app is in the background is withdrawn after 5 minutes (timer path)', async () => {
    registerDecisionHost();
    const p = ask();
    visible = false;
    notifyVisibility(false);
    advance(HIDDEN_DEFER_MS - 1000);
    assert.equal(getDecisionSnapshot().current?.key, 'k1', 'still waiting for the user');
    advance(2000);
    assert.equal(await p, 'defer');
    assert.equal(getDecisionSnapshot().current, null);
  });

  it('coming back before the limit keeps the dialog; coming back after the limit (timers frozen) withdraws it', async () => {
    registerDecisionHost();
    const p = ask();
    visible = false;
    notifyVisibility(false);
    clock += HIDDEN_DEFER_MS - 5_000; // no timer callbacks: the page was frozen
    visible = true;
    notifyVisibility(true);
    assert.equal(getDecisionSnapshot().current?.key, 'k1', 'back in time: the question is still there');
    answerDecision(getDecisionSnapshot().current!.id, 'keep_mine');
    assert.equal(await p, 'keep_mine');

    const q = ask('k2');
    visible = false;
    notifyVisibility(false);
    clock += HIDDEN_DEFER_MS + 1_000;
    visible = true;
    notifyVisibility(true);
    assert.equal(await q, 'defer');
  });

  it('a hide/show cycle does not leave a stale timer that withdraws a later question', async () => {
    registerDecisionHost();
    notifyVisibility(false);
    advance(60_000);
    notifyVisibility(true);
    const p = ask();
    advance(HIDDEN_DEFER_MS * 2);
    assert.equal(getDecisionSnapshot().current?.key, 'k1', 'the old hide timer was cancelled');
    answerDecision(getDecisionSnapshot().current!.id, 'take_theirs');
    assert.equal(await p, 'take_theirs');
  });

  it('nothing is asked while the forced-update gate covers the app', async () => {
    registerDecisionHost();
    setBackLocked(true);
    try {
      assert.equal(await ask('gate'), 'defer');
      assert.equal(getDecisionSnapshot().current, null);
    } finally {
      setBackLocked(false);
    }
  });

  it('losing the host (unmount) withdraws every open question instead of hanging', async () => {
    const unregister = registerDecisionHost();
    const p = ask();
    unregister();
    assert.equal(await p, 'defer');
  });

  it('notifies subscribers on every change and deferAll reports how many it withdrew', async () => {
    registerDecisionHost();
    let notified = 0;
    const off = subscribeDecisions(() => (notified += 1));
    const a = ask('a');
    ask('b');
    assert.equal(deferAllDecisions(), 2);
    assert.equal(await a, 'defer');
    assert.ok(notified >= 3);
    off();
  });
});
