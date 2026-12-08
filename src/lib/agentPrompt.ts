/**
 * Copyable connection prompt for the user's agent. Pure (no server imports) so the profile UI and the API share it.
 * It deliberately contains NO token. Both languages instruct the agent to talk to the user in Hebrew:
 * the language switch only changes the language of the instructions (some agents follow English instructions more reliably).
 */
export type AgentPromptLang = 'he' | 'en';

export function isAgentPromptLang(v: unknown): v is AgentPromptLang {
  return v === 'he' || v === 'en';
}

export function buildAgentConnectionPrompt(serverUrl: string, lang: AgentPromptLang = 'en'): string {
  if (lang === 'he') {
    return [
      'אני רוצה לחבר אותך לחשבון SPOT Fitness שלי דרך חיבור MCP, כדי שתוכל לרשום עבורי שתיית מים.',
      `כתובת שרת ה-MCP: ${serverUrl}`,
      'כלי זמין: log_water, מוסיף מים לצריכה של היום (שעון ישראל).',
      '',
      'אין לי עדיין טוקן. הדרך אותי שלב אחרי שלב, ובקצרה:',
      '1. באפליקציית SPOT Fitness: פרופיל ← כרטיס "חיבור סוכנים" ← "חבר סוכן חדש". שם אזין את הסיסמה שלי, אאשר שלא אדביק את הטוקן בצ׳אט, ואקבל טוקן שמוצג פעם אחת בלבד. הוא מתחיל ב-spot_pat_ ותקף רק לכתובת השרת למעלה.',
      '2. אצלך: פתח את הגדרות החיבורים (Connectors / MCP / Integrations), הוסף חיבור מותאם אישית עם כתובת השרת למעלה, והסבר לי איפה בדיוק בממשק שלך מדביקים טוקן.',
      '3. את הטוקן מדביקים רק בשדה המיועד לסודות (כספת / secret / שדה Authorization או Bearer token בהגדרות החיבור), בהתאם לכללי האבטחה של הסוכן שלך. לא בשיחה, לא בהודעה אליך ולא בהערות.',
      '',
      'כללים:',
      '- דבר איתי תמיד בעברית.',
      '- לעולם אל תבקש ממני להדביק את הטוקן בצ׳אט. אם הדבקתי אותו כאן בטעות, אמור לי מיד לנתק אותו באפליקציה (פרופיל ← חיבור סוכנים ← נתק) וליצור טוקן חדש.',
      '- השתמש ב-log_water רק כשאני אומר ששתיתי. הכמות (amount_ml, בין 50 ל-2000) נוספת לסך של היום ואינה מחליפה אותו.',
      '- לכל שתייה צור idempotency_key חדש וייחודי (8-64 תווים: אותיות, ספרות, _ או -). השתמש באותו מפתח רק כשאתה מנסה שוב את אותה קריאה.',
      '- אם הכלי מחזיר שגיאה, הסבר לי בקצרה ובעברית מה קרה ואל תנסה לעקוף אותה.',
    ].join('\n');
  }
  return [
    'I want to connect you to my SPOT Fitness account through an MCP connector so you can log my water intake.',
    `MCP server URL: ${serverUrl}`,
    "Tool available: log_water, adds water to today's intake (Israel time).",
    '',
    'I do not have a token yet. Guide me step by step, briefly:',
    '1. In the SPOT Fitness app: Profile (פרופיל) > the "Agent connections" card (חיבור סוכנים) > "Connect a new agent" (חבר סוכן חדש). There I enter my password, confirm that I will not paste the token into a chat, and receive a token that is shown only once. It starts with spot_pat_ and is valid only for the server URL above.',
    '2. On your side: open your connector settings (Connectors / MCP / Integrations), add a custom connector with the server URL above, and tell me exactly where in YOUR interface a token is pasted.',
    '3. The token goes only into the field meant for secrets (a vault / secret / Authorization or Bearer-token field in the connector settings), following YOUR security rules. Never in the conversation, never in a message to you, never in notes.',
    '',
    'Rules:',
    '- Always talk to me in Hebrew (עברית), even though these instructions are in English.',
    '- NEVER ask me to paste the token into the chat. If I paste it here by mistake, tell me at once to revoke it in the app (Profile > Agent connections > disconnect) and create a new one.',
    "- Use log_water only when I tell you I drank. The amount (amount_ml, 50 to 2000) is ADDED to today's total, it does not replace it.",
    '- Generate a NEW unique idempotency_key for every drink (8-64 chars: letters, digits, _ or -). Reuse a key only when retrying that same call.',
    '- If the tool returns an error, explain briefly in Hebrew what happened and do not try to work around it.',
  ].join('\n');
}
