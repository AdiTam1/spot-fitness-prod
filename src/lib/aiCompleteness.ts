/**
 * Warnings the app shows after an AI meal analysis or correction whose result may be incomplete:
 * - the model's answer was cut at its length limit even after the server asked it once for the rest
 *   (`incomplete.reason === 'cut'`, `incomplete.kept` = items that arrived whole);
 * - a dish had more components than are kept (`incomplete.componentsCutDish`, `componentsKept`);
 * - the model gave no grams for some items, which were set to 100 g (`gramsMissing`).
 * `truncated: true` without `incomplete` comes from an older server: generic wording.
 * One wording for the drawer (foreground) and the page (background jobs).
 */
export interface AiCompletenessData {
  truncated?: unknown;
  incomplete?: { reason?: unknown; kept?: unknown; componentsCutDish?: unknown; componentsKept?: unknown } | null;
  gramsMissing?: unknown;
}

export function aiCompletenessMessages(data: AiCompletenessData | null | undefined, mealName?: string): { title: string; message: string }[] {
  if (!data) return [];
  const out: { title: string; message: string }[] = [];
  const where = mealName ? ` עבור ${mealName}` : '';
  const inc = data.incomplete && typeof data.incomplete === 'object' ? data.incomplete : null;
  const kept = Number(inc?.kept);
  if (inc?.reason === 'cut') {
    out.push({
      title: 'ייתכן שחסרים פריטים',
      message: `תשובת ה-AI${where} ארוכה מדי ונקטעה גם אחרי ניסיון השלמה. נשמרו ${Number.isFinite(kept) ? kept : 'רק ה'} פריטים שלמים — ייתכן שהיו עוד אחריהם. בדוק שכל מה שאכלת מופיע והוסף את מה שחסר.`,
    });
  }
  if (typeof inc?.componentsCutDish === 'string' && inc.componentsCutDish) {
    out.push({
      title: 'חלק מהמרכיבים לא נשמרו',
      message: `במנה "${inc.componentsCutDish}"${where} היו יותר מ-${Number(inc.componentsKept) || 20} מרכיבים, ונשמרו רק ${Number(inc.componentsKept) || 20} הראשונים. בדוק שהמרכיבים החשובים מופיעים.`,
    });
  }
  if (!inc && data.truncated === true) {
    out.push({
      title: 'ייתכן שחסרים פריטים',
      message: `תשובת ה-AI${where} נקטעה ונשמרו רק הפריטים השלמים. בדוק שכל מה שאכלת מופיע והוסף את מה שחסר.`,
    });
  }
  const missing = Array.isArray(data.gramsMissing)
    ? data.gramsMissing.filter((n): n is string => typeof n === 'string' && n.length > 0).slice(0, 6)
    : [];
  if (missing.length > 0) {
    out.push({
      title: 'חסרה כמות לחלק מהפריטים',
      message: `ה-AI לא נתן כמות ל: ${missing.join(', ')}. נקבעו 100 גרם זמנית — עדכן את הכמות האמיתית.`,
    });
  }
  return out;
}

export function notifyAiCompleteness(
  data: AiCompletenessData | null | undefined,
  show: (n: { title: string; message: string }) => void,
  mealName?: string
): void {
  for (const n of aiCompletenessMessages(data, mealName)) show(n);
}
