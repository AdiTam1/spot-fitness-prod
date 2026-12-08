'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AGENT_SAVED_HOLD_MS,
  AGENT_STATE_TEXT_HE,
  countAgentJobs,
  deriveAgentState,
} from '@/lib/agentStatus';
import type { PendingAiMealJob } from '@/types/nutrition';

interface Props {
  /** Edits waiting in the offline queue. */
  outboxPending: number;
  /** Edits the queue gave up on. */
  outboxDead: number;
  /** The trainee's AI meal jobs (server + local), already merged. */
  jobs: PendingAiMealJob[];
}

/**
 * Polite live region. `data-agent-state` is idle | saving | saved | failed and `data-agent-pending` is the number
 * of things still in flight. Visually hidden (class `agent-status`), but present in the DOM and read by
 * screen readers. "saved" is only shown when work really finished (an edit left the queue or an AI job
 * completed), never when a job was just cancelled.
 */
export default function AgentStatusRegion({ outboxPending, outboxDead, jobs }: Props) {
  const counts = countAgentJobs(jobs);
  const busy = outboxPending + counts.processing;
  const [recentlyFinished, setRecentlyFinished] = useState(false);
  const prev = useRef({ pending: outboxPending, completed: counts.completed });
  const wasBusy = useRef(false);
  const workDone = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (outboxPending < prev.current.pending || counts.completed > prev.current.completed) {
      workDone.current = true;
    }
    prev.current = { pending: outboxPending, completed: counts.completed };

    if (busy > 0) {
      wasBusy.current = true;
      setRecentlyFinished(false);
      return;
    }
    if (!wasBusy.current) return;
    wasBusy.current = false;
    const finished = workDone.current;
    workDone.current = false;
    if (!finished) return;
    setRecentlyFinished(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setRecentlyFinished(false), AGENT_SAVED_HOLD_MS);
  }, [busy, outboxPending, counts.completed]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  const state = deriveAgentState({
    outboxPending,
    outboxDead,
    aiProcessing: counts.processing,
    aiFailed: counts.failed,
    recentlyFinished,
  });
  return (
    <div
      id="agent-status"
      className="agent-status"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-agent-guide="/llms.txt"
      data-agent-state={state}
      data-agent-pending={busy}
    >
      {AGENT_STATE_TEXT_HE[state]}
    </div>
  );
}
