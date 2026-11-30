import { AsyncLocalStorage } from 'node:async_hooks';

/** What `recordAiUsage` needs to know about the HTTP request an AI call happens in. */
export interface AiRequestSnapshot {
  requestId: string;
  routePattern: string;
  actorId?: string;
  actorRole?: string;
  actionName?: string;
}

export const aiRequestContext = new AsyncLocalStorage<{ snapshot: () => AiRequestSnapshot }>();
