/**
 * Word-stem matching for short personal lists (saved meals, personal foods), shared by the app (client) and MCP (server).
 * "קציצה" finds "קציצות ברוטב עגבניות" and "קציצת בקר": both sides drop the common Hebrew noun endings before comparing,
 * and a query word may be the start of a text word ("קצי" finds "קציצות"). No AI, no network: cheap and predictable.
 * Meaning-level matches (a different word for a related dish) come from the semantic search, not from here.
 */

const FINAL_FORMS: Record<string, string> = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
// longest first; only stripped while the stem keeps at least MIN_STEM letters. Matching normalizes final letters
// first (ם -> מ), so the plural ending is listed in both forms: with only 'ים', "ביצים" never matched "ביצה".
const SUFFIXES = ['יות', 'ות', 'ים', 'ימ', 'ית', 'ה', 'ת', 'י'];
const MIN_STEM = 3;

export function normalizeMatchText(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[֑-ׇ]/g, '') // niqqud and cantillation
    .replace(/[ךםןףץ]/g, (c) => FINAL_FORMS[c] || c)
    .replace(/['"`׳״\-–—,.()/\\_:;!?+|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Drops one common Hebrew noun/adjective ending ("קציצות" -> "קציצ", "קציצה" -> "קציצ"); other words are kept as they are. */
export function stemWord(word: string): string {
  if (!/[א-ת]/.test(word)) return word;
  for (const s of SUFFIXES) {
    if (word.length - s.length >= MIN_STEM && word.endsWith(s)) return word.slice(0, -s.length);
  }
  return word;
}

const words = (text: string) => normalizeMatchText(text).split(' ').filter(Boolean);

/**
 * True when every query word (2+ letters) matches some word of the text: the same stem, or the query word/stem is the
 * start of the text word or of its stem. One-letter query words are ignored.
 */
export function matchesByStem(query: string, text: string): boolean {
  const q = words(query).filter((w) => w.length >= 2);
  if (q.length === 0) return false;
  const hay = words(text).map((w) => ({ w, s: stemWord(w) }));
  return q.every((qw) => {
    const qs = stemWord(qw);
    return hay.some(({ w, s }) => s === qs || w.startsWith(qw) || w.startsWith(qs) || s.startsWith(qs));
  });
}
