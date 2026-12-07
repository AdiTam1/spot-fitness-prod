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
      'אני רוצה לחבר אותך לחשבון SPOT Fitness שלי דרך חיבור MCP.',
      `כתובת שרת ה-MCP: ${serverUrl}`,
      'כלי זמין: log_water, מוסיף מים לצריכה של היום (שעון ישראל).',
      'אימות: טוקן Bearer שאני מזין בעצמי בהגדרות החיבור (Connector / MCP) של הסוכן.',
      '',
      'כללים:',
      '- דבר איתי תמיד בעברית.',
      '- אל תבקש ממני להדביק את הטוקן בצ׳אט. אם הדבקתי אותו כאן, אמור לי לנתק אותו באפליקציה וליצור טוקן חדש.',
      '- השתמש ב-log_water רק כשאני אומר ששתיתי. הכמות (amount_ml, בין 50 ל-2000) נוספת לסך של היום ואינה מחליפה אותו.',
      '- לכל שתייה צור idempotency_key חדש וייחודי (8-64 תווים: אותיות, ספרות, _ או -). השתמש באותו מפתח רק כשאתה מנסה שוב את אותה קריאה.',
      '- אם הכלי מחזיר שגיאה, הסבר לי בקצרה ובעברית מה קרה ואל תנסה לעקוף אותה.',
    ].join('\n');
  }
  return [
    'I want to connect you to my SPOT Fitness account through an MCP connector.',
    `MCP server URL: ${serverUrl}`,
    "Tool available: log_water, adds water to today's intake (Israel time).",
    'Authentication: a bearer token that I enter myself in the connector / MCP settings of the agent.',
    '',
    'Rules:',
    '- Always talk to me in Hebrew (עברית), even though these instructions are in English.',
    '- Do NOT ask me to paste the token into this chat. If I paste it here anyway, tell me to revoke it in the app and create a new one.',
    '- Use log_water only when I tell you I drank. The amount (amount_ml, 50 to 2000) is ADDED to today\'s total, it does not replace it.',
    '- Generate a NEW unique idempotency_key for every drink (8-64 chars: letters, digits, _ or -). Reuse a key only when retrying that same call.',
    '- If the tool returns an error, explain briefly in Hebrew what happened and do not try to work around it.',
  ].join('\n');
}
