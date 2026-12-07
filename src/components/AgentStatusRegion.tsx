'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AGENT_SAVED_HOLD_MS,
  AGENT_STATE_TEXT_HE,
  deriveAgentState,
  type AgentStateInput,
} from '@/lib/agentStatus';

type Props = Omit<AgentStateInput, 'recentlyFinished'>;

/**
 * Polite live region. `data-agent-state` is idle | saving | saved | failed and `data-agent-pending` is the number
 * of things still in flight. Visually hidden (class `agent-status`), but present in the DOM and read by
 * screen readers.
 */
export default function AgentStatusRegion(props: Props) {
  const busy = props.outboxPending + props.aiProcessing;
  const [recentlyFinished, setRecentlyFinished] = useState(false);
  const wasBusy = useRef(false);

  useEffect(() => {
    if (busy > 0) {
      wasBusy.current = true;
      setRecentlyFinished(false);
      return;
    }
    if (!wasBusy.current) return;
    wasBusy.current = false;
    setRecentlyFinished(true);
    const t = setTimeout(() => setRecentlyFinished(false), AGENT_SAVED_HOLD_MS);
    return () => clearTimeout(t);
  }, [busy]);

  const state = deriveAgentState({ ...props, recentlyFinished });
  return (
    <div
      id="agent-status"
      className="agent-status"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-agent-state={state}
      data-agent-pending={busy}
    >
      {AGENT_STATE_TEXT_HE[state]}
    </div>
  );
}
