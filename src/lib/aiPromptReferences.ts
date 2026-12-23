import { ISRAELI_FOOD_CATALOG } from '@/data/israeliFoodCatalog';
import { scoreCatalogMatch, tokenOverlap } from '@/lib/aiFoodGrounding';
import { assessCatalogItemIntegrity } from '@/lib/catalogIntegrity';
import type { FoodCatalogItem, LoggedFoodItem } from '@/types/nutrition';

/**
 * Catalog references for the meal-analysis prompt (text part of the request only).
 *
 * Only references we are willing to stand behind are sent: the row must pass the macro integrity checks, and it
 * must be a curated row (personal product, the built-in Israeli list, Ministry of Health) or be corroborated by
 * a second row from an independent source with the same calories. Otherwise a wrong scraped row would be copied
 * by the model, and grounding (which compares the catalog with the model) would then "agree" with itself.
 */

export const PROMPT_REFERENCES_MAX = 10;
const MAX_PHRASES = 4;
const PER_PHRASE = 3;
const CORROBORATION_TOL = 0.15;

/** ON by default; `AI_PROMPT_REFERENCES=0` is the kill switch. */
export function isPromptReferencesEnabled(): boolean {
  const v = (process.env.AI_PROMPT_REFERENCES || '').trim();
  return v !== '0' && v.toLowerCase() !== 'false' && v.toLowerCase() !== 'off';
}

export type ReferenceTrust = 'personal' | 'verified' | 'curated' | 'corroborated' | 'single';
export interface ReferenceCandidate {
  item: FoodCatalogItem;
  trust: ReferenceTrust;
}

/** "2 ביצים ופיתה עם חומוס, 150 גרם אורז" -> ["ביצים", "פיתה", "חומוס", "אורז"]-ish phrases (no quantities). */
export function splitMealPhrases(text: string): string[] {
  const cleaned = text
    .replace(/[0-9]+([.,][0-9]+)?\s*(גרם|ג'|גר'|גר|קג|ק"ג|מ"ל|מל|כפות|כפית|כף|יחידות|יחידה|פרוסות|פרוסה|כוסות|כוס)?/g, ' ')
    .replace(/[()"'״׳]/g, ' ');
  const parts = cleaned
    .split(/[,;\n+]|\sו(?=[א-ת]{2,})|\sעם\s|\sועם\s/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length >= 2 && p.length <= 40);
  return Array.from(new Set(parts)).slice(0, MAX_PHRASES);
}

function provenance(item: FoodCatalogItem): string {
  return `${item.source || 'unknown'}:${item.sourceSiteId || ''}`;
}

function isCurated(item: FoodCatalogItem): boolean {
  return item.source === 'custom' || item.source === 'local' || item.source === 'moh' || item.sourceSiteId === 'moh_gov';
}

/**
 * Candidate rows for one phrase, each tagged with how far it can be trusted. Rows failing the macro integrity
 * checks are never offered. `includeSingle=false` keeps only personal / curated / corroborated rows.
 */
export function selectReferenceCandidates(
  phrase: string,
  pool: FoodCatalogItem[],
  perPhrase = PER_PHRASE,
  includeSingle = true
): ReferenceCandidate[] {
  const scored = pool
    .map((item) => ({ item, score: scoreCatalogMatch(phrase, item) }))
    .filter((s) => s.score >= 76 && assessCatalogItemIntegrity(s.item).ok)
    .sort((a, b) => b.score - a.score);
  const out: ReferenceCandidate[] = [];
  for (const { item } of scored) {
    let trust: ReferenceTrust;
    if (item.source === 'custom') trust = 'personal';
    else if (item.adminVerified) trust = 'verified';
    else if (isCurated(item)) trust = 'curated';
    else if (
      scored.some(
        ({ item: o }) =>
          o.id !== item.id &&
          provenance(o) !== provenance(item) &&
          Math.abs(o.per100g.calories - item.per100g.calories) <=
            Math.max(10, CORROBORATION_TOL * Math.max(o.per100g.calories, item.per100g.calories))
      )
    )
      trust = 'corroborated';
    else trust = 'single';
    if (trust === 'single' && !includeSingle) continue;
    // Skip near-duplicates (same name) so three slots are not spent on one product.
    if (out.some((x) => x.item.name === item.name)) continue;
    out.push({ item, trust });
    if (out.length >= perPhrase) break;
  }
  return out;
}

/** Strict variant (personal / curated / corroborated only). */
export function selectTrustedReferences(
  phrase: string,
  pool: FoodCatalogItem[],
  perPhrase = PER_PHRASE
): FoodCatalogItem[] {
  return selectReferenceCandidates(phrase, pool, perPhrase, false).map((c) => c.item);
}

const TRUST_LABEL_HE: Record<ReferenceTrust, string> = {
  personal: 'מוצר אישי של המשתמש',
  verified: 'אומת ע״י מנהל SPOT',
  curated: 'מאגר מקורי/משרד הבריאות',
  corroborated: 'שני מקורות מסכימים',
  single: 'מקור יחיד לא מאומת',
};

export interface HistoryRef {
  item: FoodCatalogItem;
  count: number;
}

/**
 * Foods this trainee logged recently that did NOT come from an AI estimate (catalog / barcode / manual), most
 * frequent first. Used as the candidate pool when the request has no typed text (photo only), because nothing
 * can be searched for before the model has seen the picture. AI-estimated rows are excluded on purpose: the
 * model would just be handed back its own earlier guesses.
 */
export function selectHistoryReferences(
  logs: Record<string, { meals?: Record<string, { items?: LoggedFoodItem[] }> }> | undefined,
  opts: { days?: number; max?: number; now?: Date } = {}
): HistoryRef[] {
  if (!logs) return [];
  const days = opts.days ?? 21;
  const max = opts.max ?? 6;
  const cutoff = new Date((opts.now ?? new Date()).getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const tally = new Map<string, HistoryRef>();
  for (const [date, log] of Object.entries(logs)) {
    if (date < cutoff) continue;
    for (const meal of Object.values(log?.meals || {})) {
      for (const it of meal?.items || []) {
        if (!it || it.source === 'ai-photo' || it.source === 'ai-text' || !it.per100g) continue;
        const name = (it.name || '').trim();
        if (!name) continue;
        const asCatalog: FoodCatalogItem = {
          id: it.matchedCatalogId || `hist:${name}`,
          name,
          category: 'history',
          per100g: it.per100g,
          units: [],
          source: 'custom',
        };
        if (!assessCatalogItemIntegrity(asCatalog).ok) continue;
        const cur = tally.get(name);
        if (cur) cur.count += 1;
        else tally.set(name, { item: asCatalog, count: 1 });
      }
    }
  }
  return Array.from(tally.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, max);
}

export function formatReferenceLine(item: FoodCatalogItem): string {
  const p = item.per100g;
  return `${item.name}${item.brand ? ` (${item.brand})` : ''}: ${Math.round(p.calories)} קק״ל, ח׳ ${p.protein}, פ׳ ${p.carbs}, ש׳ ${p.fat} ל-100 גרם`;
}

export const REFERENCE_BLOCK_HEADER_HE =
  `ערכי ייחוס ממאגר (לעזר בלבד, לא חובה!). חשוב: לפעמים ערך במאגר מדויק ואמין מאוד (במיוחד מוצר ממותג שהמותג והמצב ברורים, או מוצר אישי), ולפעמים הוא שגוי, ישן, או של מצב הכנה אחר (גולמי/יבש מול מבושל/אפוי/מטוגן) או של מוצר דומה אך לא זהה — ולכן נדרש שיקול דעת בכל פריט. ` +
  `אופן העבודה לכל פריט: (1) קודם העריך בעצמך את per100g לפי הידע שלך, מה שרואים בתמונה, תווית/טבלת ערכים שבתמונה והטקסט של המתאמן; (2) השווה לערכי הייחוס; ` +
  `(2א) ודא שמצב ההכנה של הייחוס (גולמי/יבש/מבושל/אפוי/מטוגן) תואם למצב ההגשה של הפריט — ערך של מצב אחר אינו מתאים כמות שהוא; (3) החלט מה הכי נכון למשתמש: "own" = ההערכה שלך, "catalog" = ערך ייחוס כפי שהוא (רק אם זה בבירור אותו מאכל, אותו מצב הכנה ואותו מותג כשצוין), "blend" = ערך ביניים/נטייה לאחד מהם כשכל אחד מדויק חלקית. ` +
  `אם ערך ייחוס חורג משמעותית מהידע שלך או מהמראה — אל תאמץ אותו. תווית על אריזה בתמונה גוברת תמיד על כל ייחוס. כלל 3 (טקסט המתאמן גובר) חל גם על הייחוסים. ` +
  `בכל פריט ב-"items" (ובמרכיבים) הוסף שני שדות: "valueBasis" ("own" | "catalog" | "blend") ו-"refId" (הקוד של הייחוס שבו השתמשת, למשל "R2", או "" כשזו הערכה עצמית).`;

export async function buildCatalogReferenceBlock(
  userText: string,
  deps: {
    search: (phrase: string) => Promise<FoodCatalogItem[]>;
    personal?: FoodCatalogItem[];
    blockedIds?: ReadonlySet<string>;
    timeoutMs?: number;
    /** false = personal / curated / corroborated only (old behaviour). Default true: uncorroborated rows are offered, labelled. */
    includeSingleSource?: boolean;
    /** Recent non-AI foods of the trainee, used when there is no typed text. */
    history?: HistoryRef[];
    /** The built-in list with admin-verified values applied (default: the shipped list). */
    builtIn?: FoodCatalogItem[];
  }
): Promise<{ block: string; items: FoodCatalogItem[]; phrases: string[]; codes: Record<string, string> }> {
  const phrases = splitMealPhrases(userText);
  const history = deps.history || [];
  if (phrases.length === 0 && history.length === 0) return { block: '', items: [], phrases, codes: {} };

  const timeoutMs = deps.timeoutMs ?? 1500;
  const withTimeout = <T,>(p: Promise<T>, fallback: T): Promise<T> =>
    Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), timeoutMs))]);

  const perPhrase = await Promise.all(
    phrases.map(async (phrase) => {
      const sql = await withTimeout(deps.search(phrase), [] as FoodCatalogItem[]);
      const all = [...(deps.personal || []), ...(deps.builtIn || ISRAELI_FOOD_CATALOG), ...sql];
      return selectReferenceCandidates(
        phrase,
        deps.blockedIds ? all.filter((c) => !deps.blockedIds!.has(c.id)) : all,
        PER_PHRASE,
        deps.includeSingleSource !== false
      );
    })
  );
  const seen = new Set<string>();
  const cands: ReferenceCandidate[] = [];
  for (const group of perPhrase) {
    for (const c of group) {
      if (seen.has(c.item.id)) continue;
      seen.add(c.item.id);
      cands.push(c);
    }
  }
  const capped = cands.slice(0, PROMPT_REFERENCES_MAX);
  const historyCapped =
    phrases.length === 0
      ? history.filter((h) => !deps.blockedIds?.has(h.item.id)).slice(0, 6)
      : [];
  if (capped.length === 0 && historyCapped.length === 0) {
    return { block: '', items: [], phrases, codes: {} };
  }

  const codes: Record<string, string> = {};
  const lines: string[] = [];
  capped.forEach((c, i) => {
    codes[`R${i + 1}`] = c.item.id;
    lines.push(`R${i + 1}. [${TRUST_LABEL_HE[c.trust]}] ${formatReferenceLine(c.item)}`);
  });
  if (historyCapped.length > 0) {
    lines.push('מאכלים שהמתאמן רשם לאחרונה ממוצר/מאגר (לא מהערכת AI; רלוונטי רק אם רואים אותם בתמונה):');
    historyCapped.forEach((h, i) => {
      codes[`H${i + 1}`] = h.item.id;
      lines.push(`H${i + 1}. [נרשם ${h.count} פעמים] ${formatReferenceLine(h.item)}`);
    });
  }
  const block = `${REFERENCE_BLOCK_HEADER_HE}\n${lines.join('\n')}`;
  return {
    block,
    items: [...capped.map((c) => c.item), ...historyCapped.map((h) => h.item)],
    phrases,
    codes,
  };
}

export const PERSONAL_PRODUCTS_IN_PROMPT_MAX = 35;

/**
 * Which personal products go to the model when there are more than `max`: the ones that share words with the
 * meal text first (more shared words first, list order as tie-break), then the rest in list order. Without
 * text the list order is unchanged.
 */
export function rankCustomFoodsForPrompt(
  catalog: FoodCatalogItem[],
  text: string,
  max = PERSONAL_PRODUCTS_IN_PROMPT_MAX
): FoodCatalogItem[] {
  if (catalog.length <= max && !text.trim()) return catalog.slice(0, max);
  if (!text.trim()) return catalog.slice(0, max);
  const scored = catalog.map((item, index) => ({
    item,
    index,
    overlap: tokenOverlap(text, `${item.name} ${item.brand || ''}`),
  }));
  scored.sort((a, b) => b.overlap - a.overlap || a.index - b.index);
  return scored.slice(0, max).map((s) => s.item);
}
