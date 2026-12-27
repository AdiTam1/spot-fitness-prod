/**
 * Meal correction without the AI (no key, or the model failed). It applies only what the text says unambiguously
 * and otherwise returns null, so the caller answers "nothing was changed": a visible failure is better than a wrong
 * diary. Supported, one item per clause: "X היה 120 גרם", "חצי מהX" / "X כפול", "בלי X"; without a name, "אכלתי חצי"
 * means the whole list and "היה 120 גרם" the only item in it. Any word it does not know makes the text unclear.
 */
import type { LoggedFoodItem } from '@/types/nutrition';
import { MAX_ITEM_GRAMS } from '@/lib/itemLimits';
import {
  hasCompositeComponents,
  recalculateParentDish,
  removeSelectedFromItems,
  scaleCompositeDishByFactor,
  scaleLoggedItemToGrams,
} from '@/lib/compositeDishes';

const FILLERS = new Set(
  ('את של זה זו רק היה הייתה היתה היו הוא היא הם בעצם בפועל אכלתי אכלנו שקל שקלה משקל במשקל המשקל כמות הכמות ' +
    'שנה תשנה עדכן תעדכן תקן תתקן צריך להיות מנה המנה הארוחה מהארוחה מהמנה הכל הכול מהכל מהכול כל').split(' ')
);
const REMOVE = /^ו?(?:בלי|ללא|הסר|תסיר|תוריד|הורד|מחק|תמחק|לא\s+אכלתי)(?=\s|$)/;
const GRAMS = /(\d+(?:\.\d+)?)\s*(?:גרם|גר['׳]?|ג['׳]|gr|g)(?![א-תa-z])/gi;
const HALF = /^[והב]?חצי$/;
const DOUBLE = /^[והב]?(?:כפול|כפולה|פעמיים)$/;

const wordsOf = (s: string): string[] =>
  s.toLowerCase().replace(/["'׳״]/g, '').split(/[^0-9a-zא-ת%.]+/).map((w) => w.replace(/^\.+|\.+$/g, '')).filter(Boolean);

/** The word as written in the item name, or with Hebrew prefixes ("מהטוסט", "האורז"). */
const sameWord = (written: string, nameWord: string): boolean =>
  written === nameWord || (written.endsWith(nameWord) && /^[והבלמש]{1,3}$/.test(written.slice(0, -nameWord.length)));

interface Candidate {
  item: LoggedFoodItem;
  words: string[];
}

function candidatesOf(items: LoggedFoodItem[]): Candidate[] {
  return items
    .flatMap((it) => [it, ...(hasCompositeComponents(it) ? it.components! : [])])
    .map((item) => ({ item, words: wordsOf(item.name).filter((w) => w.length >= 2) }));
}

/** null = unclear; `id: undefined` = the clause names no item. */
function findTarget(items: LoggedFoodItem[], words: string[]): { id?: string } | null {
  const content = words.filter((w) => !FILLERS.has(w));
  if (content.length === 0) return {};
  // Every word that is not a filler must belong to the item's name, so "30 גרם טחינה" never lands on another food.
  const matches = candidatesOf(items).filter((c) => content.every((w) => c.words.some((nw) => sameWord(w, nw))));
  const exact = matches.filter((c) => c.words.length === content.length);
  const pick = matches.length === 1 ? matches : exact;
  return pick.length === 1 ? { id: pick[0].item.id } : null;
}

function updateById(items: LoggedFoodItem[], id: string, fn: (it: LoggedFoodItem) => LoggedFoodItem): LoggedFoodItem[] {
  return items.map((it) => {
    if (it.id === id) return fn(it);
    if (!it.components?.some((c) => c.id === id)) return it;
    return recalculateParentDish({ ...it, components: it.components.map((c) => (c.id === id ? fn(c) : c)) });
  });
}

function applyClause(items: LoggedFoodItem[], clause: string): LoggedFoodItem[] | null {
  const remove = clause.match(REMOVE);
  if (remove) {
    const target = findTarget(items, wordsOf(clause.slice(remove[0].length)));
    return target?.id ? removeSelectedFromItems(items, new Set([target.id])) : null;
  }

  const gramMatches = Array.from(clause.matchAll(GRAMS));
  const words = wordsOf(clause.replace(GRAMS, ' '));
  const half = words.filter((w) => HALF.test(w)).length;
  const double = words.filter((w) => DOUBLE.test(w)).length;
  if (gramMatches.length + half + double !== 1) return null;
  const target = findTarget(items, words.filter((w) => !HALF.test(w) && !DOUBLE.test(w)));
  if (!target) return null;

  if (gramMatches.length === 1) {
    const grams = Number(gramMatches[0][1]);
    const id = target.id ?? (items.length === 1 ? items[0].id : undefined);
    if (!id || !(grams >= 1 && grams <= MAX_ITEM_GRAMS)) return null;
    return updateById(items, id, (it) => scaleLoggedItemToGrams(it, grams));
  }
  const factor = half ? 0.5 : 2;
  const scale = (it: LoggedFoodItem) => scaleCompositeDishByFactor(it, factor);
  return target.id ? updateById(items, target.id, scale) : items.map(scale);
}

const signature = (items: LoggedFoodItem[]): string =>
  JSON.stringify(items.map((it) => [it.id, it.grams, (it.components || []).map((c) => [c.id, c.grams])]));

/** The corrected list (untouched items keep their identity), or null when the text is unclear or changes nothing. */
export function adjustMealFallback(items: LoggedFoodItem[], prompt: string): LoggedFoodItem[] | null {
  const clauses = prompt
    .split(/[,;\n]+|\.(?!\d)|\s+(?=ו(?:בלי|ללא)\s)/)
    .map((c) => c.trim())
    .filter(Boolean);
  if (clauses.length === 0) return null;
  let next = items;
  for (const clause of clauses) {
    const res = applyClause(next, clause);
    if (!res) return null;
    next = res;
  }
  return signature(next) === signature(items) ? null : next;
}
