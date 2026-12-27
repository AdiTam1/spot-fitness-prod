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
export const AGENT_GUIDE_BODY = 'חדש: העתקה, שכפול והעברה של אוכל בין ארוחות וימים, והוצאת רכיב ממנה. העתק את העדכון ושלח אותו לסוכן.';

/** The bell shows two lines only, so the action comes first. */
export const AGENT_GUIDE_SHORT = 'העתק את העדכון ושלח אותו לסוכן. חדש: העתקה והעברה של אוכל בין ארוחות.';

/**
 * What an agent that is already connected needs: only the news. The full prompt opens with connection steps, which
 * would send it back to explaining how to connect. No token and no address in it. Write it for a user who skipped
 * earlier updates: keep older news that still matters when you bump the version.
 */
export const AGENT_GUIDE_UPDATE: Record<'he' | 'en', string> = {
  he: [
    'עדכון לחיבור SPOT Fitness שכבר פעיל אצלך. החיבור והטוקן לא משתנים, וכל הכללים שקיבלת ממני ממשיכים לחול.',
    '',
    'מה חדש:',
    '- copy_food_items: העתקת אוכל שכבר רשום ביומן לארוחה או ליום אחר, או לתוך מנה ("אותה ארוחת בוקר כמו אתמול"). בלי יעד: שכפול במקום ("אכלתי עוד אחת").',
    '- move_food_items: העברת אוכל שנרשם במקום הלא נכון. השתמש בו ולא בהעתקה ומחיקה. בלי יעד: הוצאת רכיב מתוך מנה.',
    '- כתיבה לתאריך של יותר מ־14 ימים אחורה: אישור שלי לתאריך תקף 6 שעות. בהעברה בין שני תאריכים ישנים אישור אחד מכסה את שניהם.',
    '',
    'לפני העתקה או העברה אמור לי מה, מאיפה ולאן, וחכה לאישור שלי.',
    'אם הכלים האלה לא מופיעים אצלך, בקש ממני לרענן את חיבור SPOT ולפתוח שיחה חדשה.',
    'עכשיו רק ענה לי בקצרה אם הכלים החדשים זמינים אצלך. אל תשנה כלום ביומן.',
  ].join('\n'),
  en: [
    'An update for the SPOT Fitness connection you already have. The connection and the token do not change, and every rule I gave you still applies.',
    '',
    'What is new:',
    '- copy_food_items: copy food already in my diary to another meal or day, or into a dish ("same breakfast as yesterday"). Without a target: duplicate it in place ("I had another one").',
    '- move_food_items: move food that was logged in the wrong place. Use it instead of copy and delete. Without a target: take a part out of a dish.',
    '- Writing to a date more than 14 days back: my confirmation of a date is valid for 6 hours. When moving between two old dates, one confirmation covers both.',
    '',
    'Before you copy or move, tell me what, from where and to where, and wait for my yes.',
    'If you do not see these tools, ask me to refresh the SPOT connection and start a new conversation.',
    'For now just tell me briefly whether the new tools are available to you. Do not change anything in my diary.',
  ].join('\n'),
};

/** What a client says it showed the user, never more than this server knows. Missing (an older app) = version 1. */
export function guideVersionFrom(v: unknown): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, AGENT_GUIDE_VERSION) : 1;
}
