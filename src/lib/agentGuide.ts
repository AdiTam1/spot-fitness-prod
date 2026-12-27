/**
 * Version of the connection prompt (src/lib/agentPrompt.ts) the user pastes to their agent. A pasted prompt does not
 * update itself, so users whose agent got an older one see a notice in the bell and in the "חיבור סוכנים" card.
 *
 * Bump AGENT_GUIDE_VERSION (and the date and text) only when it is worth asking users to paste again: new abilities or
 * a changed rule, not a wording fix. The notice goes only to agents that may write to the diary (agentGuideNoticeFor).
 * Pure: shared by the server and the UI.
 */
export const AGENT_GUIDE_VERSION = 2;
export const AGENT_GUIDE_UPDATED_AT = '2026-12-27T12:00:00.000Z';
export const AGENT_GUIDE_TITLE = 'הסוכן שלך יכול לעשות יותר';
export const AGENT_GUIDE_BODY = 'חדש: העתקה, שכפול והעברה של אוכל בין ארוחות וימים, והוצאת רכיב ממנה. העתק את ההוראות המעודכנות ושלח אותן לסוכן.';

/** The bell shows two lines only, so the action comes first. */
export const AGENT_GUIDE_SHORT = 'העתק את ההוראות המעודכנות ושלח אותן לסוכן. חדש: העתקה והעברה של אוכל בין ארוחות.';

/** What a client says it showed the user, never more than this server knows. Missing (an older app) = version 1. */
export function guideVersionFrom(v: unknown): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, AGENT_GUIDE_VERSION) : 1;
}
