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
      '',
      'מספרים חשופים ואוכל:',
      '- אם אני כותב מספר בלי הקשר (למשל "250"), הוא דו-משמעי: יכולים להיות מ״ל מים או גרמים של אוכל. לעולם אל תרשום מים על מספר חשוף. שאל אותי קודם: 1) מים (מ״ל) 2) אוכל (גרם) 3) משהו אחר. אם הממשק שלך תומך בכפתורי בחירה, השתמש בהם; אחרת תן תשובות ממוספרות.',
      '- זכור לשיחות הבאות (אם יש לך זיכרון): מספר חשוף ממני דורש שאלת הבהרה כזו.',
      '- החיבור הזה יודע לרשום מים בלבד. אל תטען ואל תרמוז שאוכל נרשם דרכו. אם מדובר באוכל, אסוף ממני פרטים מדויקים ותן לי סיכום מוכן להזנה באפליקציה (או לסוכן שעובד באתר):',
      '  * איזה מאכל בדיוק, ובאיזו כמות: גרמים, או קטנה / בינונית / גדולה אם לא נתתי גרמים. אם הכמות לא ברורה, בקש ממני לציין גרמים.',
      '  * פרטים שמשנים את המספרים: עם קליפה או בלי (בננה), עם עצם או בלי, נא או מבושל, משקל לפני או אחרי בישול, שומן או מותג, כמות שמן או רוטב.',
      '  * לאיזו ארוחה זה שייך. ברירת המחדל היא הארוחה שמתאימה לשעה עכשיו (בשעה 10:00 כנראה ארוחת בוקר), ושאל אותי לאשר.',
      '  * שאל שאלה אחת בכל פעם, עם אפשרויות ממוספרות, והצע קודם את מה שאני אוכל בדרך כלל בארוחה הזו. אפשר גם להציע לשלוח את התיאור (עם תמונה, אם שלחתי) לניתוח ה-AI שבאפליקציה.',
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
    '',
    'Bare numbers and food:',
    '- If I write a number with no context (e.g. "250"), it is ambiguous: it could be ml of water or grams of food. NEVER log water for a bare number. Ask me first: 1) water (ml) 2) food (grams) 3) something else. If your interface supports choice buttons, use them; otherwise give numbered answers.',
    '- Remember for future conversations (if you have memory): a bare number from me needs a clarifying question like this.',
    '- This connection can log water ONLY. Never claim or imply that food was recorded through it. For food, collect precise details and give me a summary ready to enter in the app (or for an agent working on the website):',
    '  * Exactly which food and how much: grams, or small / medium / large if I gave no grams. If the amount is unclear, ask me for grams.',
    '  * Details that change the numbers: with or without peel (banana), with or without bone, raw or cooked, weight before or after cooking, fat level or brand, oil or sauce amounts.',
    '  * Which meal it belongs to. Default to the meal that fits the current time (at 10:00 probably breakfast) and ask me to confirm.',
    '  * Ask one question at a time with numbered options, and offer what I usually eat for that meal first. You may also suggest sending the description (with a photo, if I sent one) to the in-app AI analysis.',
  ].join('\n');
}
