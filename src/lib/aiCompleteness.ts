/**
 * Warnings the app shows after an AI meal analysis or correction whose result may be incomplete: the model's answer
 * was cut (`truncated`), or it gave no grams for some items, which were set to 100 g (`gramsMissing`).
 * One wording for the drawer (foreground) and the page (background jobs).
 */
export function notifyAiCompleteness(
  data: { truncated?: unknown; gramsMissing?: unknown } | null | undefined,
  show: (n: { title: string; message: string }) => void,
  mealName?: string
): void {
  if (!data) return;
  const where = mealName ? ` עבור ${mealName}` : '';
  if (data.truncated === true) {
    show({
      title: 'ייתכן שחסרים מרכיבים',
      message: `תשובת ה-AI${where} נקטעה ונשמרו רק המרכיבים השלמים. בדוק שכל הפריטים והגרמים מופיעים והוסף את מה שחסר.`,
    });
  }
  const missing = Array.isArray(data.gramsMissing)
    ? data.gramsMissing.filter((n): n is string => typeof n === 'string' && n.length > 0).slice(0, 6)
    : [];
  if (missing.length > 0) {
    show({
      title: 'חסרה כמות לחלק מהפריטים',
      message: `ה-AI לא נתן כמות ל: ${missing.join(', ')}. נקבעו 100 גרם זמנית — עדכן את הכמות האמיתית.`,
    });
  }
}
