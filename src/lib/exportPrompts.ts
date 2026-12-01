/**
 * Ready-made prompts for pasting into an external AI together with the exported data.
 * Generated client-side (zero FOT). Hebrew, explicit about output format, and always carries the
 * time-inaccuracy caveat. Exported data is attached separately (file) or embedded in a compact text form.
 */
import type { ExportMeal, MealExportChunk } from '@/lib/mealExport';

export type PromptAudience = 'coach' | 'admin';

export interface PromptTemplate {
  id: string;
  audience: PromptAudience;
  title: string;
  description: string;
  body: string;
}

const TIME_CAVEAT =
  'אזהרת דיוק זמנים: שעות הארוחות אינן מהימנות. מתאמנים מתעדים לעיתים באיחור או בדיעבד ובוחרים שעה ידנית; ' +
  'חותמות הזמן של המערכת (תיעוד ראשון / עדכון אחרון) משקפות מתי נשמר הרישום ולא בהכרח מתי נאכל. ' +
  'אין לבסס מסקנות על שעת ארוחה בודדת; מותר להסיק על הרגלים רק כשיש דפוס עקבי בכמה ימים, ויש לציין זאת כהסתייגות.';

const DATA_NOTE =
  'מבנה הנתונים: JSON (או טקסט קומפקטי) עם ימים; לכל יום יעדים (targets) מול סה"כ (totals), וארוחות עם פריטים (שם, גרם, קק"ל, חלבון, פחמימות, שומן). ' +
  'קיימים רק ארבעת ערכי המאקרו; אין סיבים, סוכר, נתרן או מיקרו-נוטריינטים — אל תמציא אותם. ' +
  'רכיבים מקוננים (components) כבר כלולים בערכי הפריט האב; אל תחבר אותם שוב.';

const COMMON_RULES =
  'כללים: ענה בעברית. הסתמך רק על הנתונים שצורפו; אם משהו לא ניתן לקביעה — כתוב "לא ניתן לקבוע מהנתונים". ' +
  'ציין מספרים מדויקים מהנתונים ולא הערכות כלליות. אל תיתן אבחנות רפואיות.';

export const PROMPT_TEMPLATES: PromptTemplate[] = [
  {
    id: 'coach-weekly-macros',
    audience: 'coach',
    title: 'ניתוח קלורי ומאקרו שבועי',
    description: 'ממוצעים שבועיים מול יעד, ימים חריגים והמלצות לשבוע הבא.',
    body: [
      'אתה דיאטן קליני ומאמן תזונה בכיר. מצורפים נתוני תזונה של מתאמן אחד לתקופה מוגדרת.',
      'המשימה: נתח את צריכת הקלוריות והמאקרו מול היעדים.',
      DATA_NOTE,
      TIME_CAVEAT,
      'פורמט הפלט (בדיוק בסדר הזה):',
      '1. טבלה שבועית (Markdown): שבוע | ממוצע קק"ל | יעד | סטייה % | ממוצע חלבון | פחמימות | שומן | ימים מתועדים.',
      '2. עד 5 ימים חריגים (הכי רחוקים מהיעד) עם הסיבה הסבירה מתוך הארוחות עצמן.',
      '3. 3 ממצאים עיקריים, כל אחד במשפט אחד עם מספר.',
      '4. 3 המלצות מעשיות למאמן לשבוע הבא (ספציפיות, ניתנות לביצוע).',
      '5. הסתייגויות: ימים עם תיעוד חלקי או חשוד.',
      COMMON_RULES,
    ].join('\n\n'),
  },
  {
    id: 'coach-adherence-weight',
    audience: 'coach',
    title: 'ציות ומגמת שקילות',
    description: 'עקביות תיעוד, עמידה ביעדים ומגמת משקל לאורך התקופה.',
    body: [
      'אתה מאמן כושר ותזונה מנוסה. מצורפים נתוני תזונה, שקילות וצ\'ק-אין של מתאמן אחד.',
      'המשימה: הערך עד כמה המתאמן מתמיד ועומד ביעדים, ומה מגמת המשקל.',
      DATA_NOTE,
      TIME_CAVEAT,
      'פורמט הפלט:',
      '1. ציון ציות 0-100 עם נוסחה קצרה שהשתמשת בה (למשל: % ימים מתועדים, % ימים בטווח ±10% מהיעד).',
      '2. מגמת משקל: שינוי כולל, קצב שבועי ממוצע, והאם זה מתיישב עם הצריכה הקלורית. התחשב בכך שיש מעט שקילות ושהן רועשות.',
      '3. דפוסים שחוזרים (למשל סופי שבוע, ארוחה מסוימת שחורגת) — רק אם מופיעים לפחות 3 פעמים.',
      '4. 3 שאלות שכדאי לשאול את המתאמן בשיחה הבאה.',
      COMMON_RULES,
    ].join('\n\n'),
  },
  {
    id: 'coach-trainee-summary',
    audience: 'coach',
    title: 'סיכום קצר לשליחה למתאמן',
    description: 'הודעה חמה וקצרה בעברית, מוכנה לוואטסאפ.',
    body: [
      'אתה מאמן תזונה אישי ותומך. כתוב הודעת סיכום קצרה למתאמן על התקופה שצורפה.',
      DATA_NOTE,
      TIME_CAVEAT,
      'דרישות: עד 120 מילים, פנייה בלשון יחיד בגוף שני, טון חם ומעודד אך כן, בלי ביקורת מושפלת, בלי אבחנות.',
      'מבנה: משפט פתיחה חיובי עם הישג אמיתי מהנתונים → נקודה אחת לשיפור עם מספר → צעד אחד קונקרטי לשבוע הקרוב.',
      'אל תזכיר שעות ארוחה. אל תמציא נתונים. פלט: טקסט ההודעה בלבד, בלי הקדמות.',
    ].join('\n\n'),
  },
  {
    id: 'coach-meal-quality',
    audience: 'coach',
    title: 'איכות ארוחות ופערי חלבון',
    description: 'אילו ארוחות/מזונות גורמים לחריגות ואיפה אפשר לשפר חלבון.',
    body: [
      'אתה דיאטן קליני. מצורפים נתוני תזונה של מתאמן אחד.',
      'המשימה: זהה אילו ארוחות ומזונות מניעים את החריגות מהיעד, ואיפה חסר חלבון.',
      DATA_NOTE,
      TIME_CAVEAT,
      'פורמט הפלט:',
      '1. 5 המזונות המשפיעים ביותר על סה"כ הקלוריות (שם, תדירות, קק"ל מצטבר).',
      '2. חלוקת חלבון בין הארוחות (ממוצע לכל סוג ארוחה); האם חלבון מפוזר או מרוכז.',
      '3. 3 החלפות מזון קונקרטיות שיחסכו קלוריות / יעלו חלבון, עם חישוב משוער מתוך הנתונים.',
      COMMON_RULES,
    ].join('\n\n'),
  },
  {
    id: 'admin-parse-errors',
    audience: 'admin',
    title: 'איתור שגיאות פענוח / קלט',
    description: 'מצא ארוחות עם ערכים שנראים שגויים והסבר למה.',
    body: [
      'אתה מהנדס QA בכיר למערכת ניתוח ארוחות מבוססת AI. מצורף ייצוא ארוחות ממספר מתאמנים (אנונימי).',
      'לכל ארוחה יש items (הערכים הסופיים), ai.savedByAi (מה ה-AI שמר), editedAfterAi, flags (חשדות שחושבו אוטומטית) ולעיתים ai.trace (פלט גולמי).',
      'המשימה: מצא ארוחות שבהן הערכים התזונתיים כנראה שגויים והסבר למה.',
      DATA_NOTE,
      TIME_CAVEAT,
      'שיטה: בדוק עקביות קלוריות מול 4/4/9, צפיפות קלורית סבירה לפי סוג המזון, גרמים הגיוניים למנה, התאמה בין שם הפריט לערכים, והבדל בין savedByAi לערך הסופי.',
      'פורמט הפלט:',
      '1. טבלת Markdown: מזהה מתאמן | תאריך | ארוחה | פריט | הערך שנמצא | הערך הצפוי (טווח) | חומרה (גבוהה/בינונית/נמוכה) | סיבה.',
      '2. עד 10 המקרים החמורים ביותר עם הסבר של 1-2 משפטים לכל אחד, ואם אפשר — השערה לגורם (פענוח תמונה, תרגום יחידה, הצמדה שגויה לקטלוג, קלט משתמש).',
      '3. מקרים שנראים חשודים אך ייתכן שתקינים (False positives) — רשימה קצרה.',
      'אל תניח שה-AI שגה כשהמשתמש ערך אחרי כן (editedAfterAi) — ציין זאת כאי-ודאות.',
      COMMON_RULES,
    ].join('\n\n'),
  },
  {
    id: 'admin-systematic-bias',
    audience: 'admin',
    title: 'הטיה שיטתית לפי סוג מזון',
    description: 'האם ה-AI מעריך בצורה עקבית יתר/חסר לקטגוריות מזון מסוימות.',
    body: [
      'אתה מדען נתונים. מצורף ייצוא ארוחות (אנונימי) שנוצרו בעיקר ע"י AI פענוח תמונה/טקסט.',
      'המשימה: מצא הטיות שיטתיות — קטגוריות מזון שבהן הערכים נוטים באופן עקבי להיות גבוהים/נמוכים מהסביר.',
      DATA_NOTE,
      TIME_CAVEAT,
      'שיטה: קבץ פריטים לקטגוריות (חלבון מן החי, פחמימות מורכבות, שמנים/רטבים, משקאות, חטיפים וכו\'), חשב לכל קטגוריה קק"ל/100 גרם בפועל ביחס לטווח מקובל, ובדוק קשר ל-source (ai-photo / ai-text / catalog / manual).',
      'השווה בין items ל-ai.savedByAi: במה המשתמשים מתקנים הכי הרבה אחרי ה-AI (מדד להטיה).',
      'פורמט הפלט:',
      '1. טבלה: קטגוריה | מספר פריטים | קק"ל/100ג׳ ממוצע | טווח צפוי | כיוון הטיה | ביטחון (גבוה/בינוני/נמוך, לפי גודל מדגם).',
      '2. 5 ההטיות המשמעותיות ביותר עם דוגמאות ממשיות מהנתונים.',
      '3. המלצות לשיפור הפרומפט / ההצמדה לקטלוג / אימות פוסט-עיבוד.',
      'ציין במפורש כשהמדגם קטן מדי למסקנה (מתחת ל-15 פריטים בקטגוריה).',
      COMMON_RULES,
    ].join('\n\n'),
  },
  {
    id: 'admin-edits-vs-ai',
    audience: 'admin',
    title: 'מה משתמשים מתקנים אחרי ה-AI',
    description: 'ניתוח הפערים בין מה שה-AI שמר לבין הערכים הסופיים.',
    body: [
      'אתה אנליסט מוצר. מצורף ייצוא ארוחות (אנונימי) עם ai.savedByAi מול items הסופיים.',
      'המשימה: הבן מה המשתמשים משנים אחרי הפענוח, ומה זה אומר על איכות ה-AI.',
      DATA_NOTE,
      TIME_CAVEAT,
      'פורמט הפלט:',
      '1. שיעור הארוחות עם editedAfterAi מתוך כלל ארוחות ה-AI.',
      '2. סוגי התיקונים הנפוצים: שינוי גרמים, החלפת פריט, הוספת פריט חסר, מחיקה — עם ספירה ודוגמה לכל סוג.',
      '3. פריטים שמתוקנים שוב ושוב (שם | מספר תיקונים | כיוון ממוצע).',
      '4. 3 המלצות מוצר/פרומפט לצמצום תיקונים.',
      COMMON_RULES,
    ].join('\n\n'),
  },
];

export function templatesFor(audience: PromptAudience): PromptTemplate[] {
  return PROMPT_TEMPLATES.filter((t) => t.audience === audience);
}

export interface BuildPromptOptions {
  template: PromptTemplate;
  from: string;
  to: string;
  anonymized: boolean;
  /** Compact text of the data to embed; omit when the data file is attached separately. */
  embeddedData?: string;
  traineeCount?: number;
}

export function buildPrompt(opts: BuildPromptOptions): string {
  const lines: string[] = [];
  lines.push(opts.template.body);
  lines.push(
    `טווח התאריכים: ${opts.from} עד ${opts.to}.` +
      (opts.traineeCount ? ` מספר מתאמנים: ${opts.traineeCount}.` : '') +
      (opts.anonymized ? ' הנתונים אנונימיים (מזהים פסאודונימיים).' : '')
  );
  if (opts.embeddedData) {
    lines.push('--- תחילת הנתונים ---\n' + opts.embeddedData + '\n--- סוף הנתונים ---');
  } else {
    lines.push('הנתונים מצורפים כקובץ JSON (או יודבקו בהודעה הבאה). המתן לנתונים לפני שאתה מתחיל, אם טרם צורפו.');
  }
  return lines.join('\n\n');
}

function mealLine(m: ExportMeal): string {
  const items = m.items
    .map((i) => `${i.name} ${i.grams}g ${i.kcal}k/${i.protein}p/${i.carbs}c/${i.fat}f`)
    .join('; ');
  const ai = m.ai?.editedAfterAi && m.ai.savedByAi
    ? ` [AI-saved: ${m.ai.savedByAi.map((i) => `${i.name} ${i.grams}g ${i.kcal}k`).join('; ')}]`
    : '';
  const flags = m.flags?.length ? ` {flags: ${m.flags.map((f) => f.code).join(',')}}` : '';
  return `  - ${m.slotName} (userTime=${m.userTime || '?'}): ${items} => ${m.totals.kcal}k/${m.totals.protein}p/${m.totals.carbs}c/${m.totals.fat}f${ai}${flags}`;
}

/** Compact text (~4x smaller than pretty JSON) for embedding in a prompt. k=kcal p=protein c=carbs f=fat. */
export function toCompactText(chunks: MealExportChunk[]): string {
  const out: string[] = ['(k=קלוריות, p=חלבון ג׳, c=פחמימות ג׳, f=שומן ג׳; זמנים = שעת משתמש, לא מהימנה)'];
  for (const c of chunks) {
    const t = c.trainee;
    out.push(`# trainee ${t.ref}${t.goal ? ` goal="${t.goal}"` : ''}`);
    if (c.weighIns?.length) out.push('weigh-ins: ' + c.weighIns.map((w) => `${w.date}=${w.weightKg}`).join(', '));
    for (const d of c.days) {
      const tg = d.targets ? ` target=${d.targets.kcal}k/${d.targets.protein}p/${d.targets.carbs}c/${d.targets.fat}f` : '';
      out.push(`${d.date} ${d.dayType}${tg} total=${d.totals.kcal}k/${d.totals.protein}p/${d.totals.carbs}c/${d.totals.fat}f`);
      for (const m of d.meals) out.push(mealLine(m));
    }
  }
  return out.join('\n');
}

/** Rough token estimate for the warning shown before embedding (Hebrew ≈ 2.2 chars/token is conservative). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2.5);
}
