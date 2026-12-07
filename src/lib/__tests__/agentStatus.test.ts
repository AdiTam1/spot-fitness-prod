import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_STATE_TEXT_HE, deriveAgentState, type AgentStateInput } from '../agentStatus';

const base: AgentStateInput = { outboxPending: 0, outboxDead: 0, aiProcessing: 0, aiFailed: 0, recentlyFinished: false };

describe('deriveAgentState', () => {
  it('is idle with nothing in flight', () => assert.equal(deriveAgentState(base), 'idle'));
  it('is saving while edits are queued or an AI job runs', () => {
    assert.equal(deriveAgentState({ ...base, outboxPending: 1 }), 'saving');
    assert.equal(deriveAgentState({ ...base, aiProcessing: 1 }), 'saving');
  });
  it('is saved only right after work finished', () => assert.equal(deriveAgentState({ ...base, recentlyFinished: true }), 'saved'));
  it('failure beats saving and saved', () => {
    assert.equal(deriveAgentState({ ...base, outboxDead: 1, outboxPending: 2, recentlyFinished: true }), 'failed');
    assert.equal(deriveAgentState({ ...base, aiFailed: 1, aiProcessing: 1 }), 'failed');
  });
  it('has Hebrew text for every state and no personal data', () => {
    assert.equal(AGENT_STATE_TEXT_HE.saved, 'נשמר');
    assert.equal(AGENT_STATE_TEXT_HE.saving, 'שומר…');
    assert.equal(AGENT_STATE_TEXT_HE.failed, 'השמירה נכשלה');
    assert.equal(AGENT_STATE_TEXT_HE.idle, '');
  });
});

import { countAgentJobs } from '../agentStatus';
import type { PendingAiMealJob } from '../../types/nutrition';

const job = (over: Partial<PendingAiMealJob>): PendingAiMealJob =>
  ({ id: 'j', targetTraineeId: 't', date: '2026-01-01', mealSlotId: 'm', mealSlotName: 'x', mode: 'text', status: 'processing', startedAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(), acknowledged: false, ...over }) as PendingAiMealJob;

describe('countAgentJobs', () => {
  it('counts running, failed (undismissed) and completed jobs', () => {
    const c = countAgentJobs([
      job({ id: 'a' }),
      job({ id: 'b', status: 'failed' }),
      job({ id: 'c', status: 'failed', acknowledged: true }),
      job({ id: 'd', status: 'completed' }),
    ]);
    assert.deepEqual(c, { processing: 1, failed: 1, completed: 1 });
  });
  it('does not count a stale processing job as running', () => {
    const old = new Date(Date.now() - 24 * 3600_000).toISOString();
    assert.equal(countAgentJobs([job({ startedAt: old, lastHeartbeatAt: old })]).processing, 0);
  });
});
