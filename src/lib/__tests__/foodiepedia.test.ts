import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  foodiepediaBarcodeFromUrl,
  nutrientKey,
  isFoodiepediaProductUrl,
  parseFoodiepediaProduct,
} from '../scrapers/foodiepediaParser';
import { isFoodiepediaEncyclopediaUrl, parseFoodiepediaEncyclopediaPage } from '../scrapers/foodiepediaEncyclopedia';
import {
  FOODIEPEDIA_DEFAULT_STOP_AFTER_TIMEOUTS,
  FOODIEPEDIA_MIN_DELAY_MS,
  emptyFoodiepediaState,
  evenlySpaced,
  runFoodiepediaCrawl,
  selectPendingFoodiepediaUrls,
} from '../scrapers/foodiepediaCrawl';
import {
  importPartialDetails,
  withoutImportedIds,
  importFoodiepediaLines,
  parseFoodiepediaJsonl,
  parseFoodiepediaPartialJsonl,
  parseFoodiepediaRejectedJsonl,
  partialToIdentity,
  rejectedToQueueRow,
} from '../scrapers/foodiepediaImport';
import { undoCatalogMerge } from '../catalogMergeLog';
import { MERGE_STATUSES, isMergeStatus, summarizeSide } from '../catalogMergeShared';
import { attachBarcodesFromPartials, foodiepediaCoreName, mergeBarcodeDuplicates } from '../scrapers/foodiepediaDedupe';
import { REVIEW_REASONS, REVIEW_REASON_LABELS, classifyReviewFields, isReviewReason } from '../catalogReviewShared';
import { buildApprovedCatalogItem, macroCalorieMismatch, parseApproveMacros, type CatalogReviewEntry } from '../catalogReviewQueue';
import { ALLOWED_SCRAPER_HOSTS } from '../scrapers/helpers';
import { ISRAELI_SCRAPERS } from '../scrapers/israeliScrapers';

const fx = (n: string) => fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8');
const productHtml = fx('foodiepedia-product-go.html');
const categoryHtml = fx('foodiepedia-category.html');
const PRODUCT_URL = 'https://foodiepedia.co.il/מחירים/חטיף-חלבון-go-בטעם-עוגיות-ושוקולד-לבן-21-גרם-חלבו-7290116936024/';

describe('foodiepedia parser', () => {
  it('extracts a per-100g product from the real page structure', () => {
    const out = parseFoodiepediaProduct(productHtml, PRODUCT_URL);
    assert.equal(out.kind, 'item');
    if (out.kind !== 'item') return;
    assert.equal(out.item.barcode, '7290116936024');
    assert.equal(out.item.id, 'foodiepedia-7290116936024');
    assert.equal(out.item.sourceSiteId, 'foodiepedia');
    assert.deepEqual(out.item.per100g, { calories: 374, protein: 34.1, carbs: 35.1, fat: 8.1 });
    assert.match(out.item.name, /חטיף חלבון GO/);
  });

  it('reads tiles whose label is split by a React comment or an inline tag (raw server HTML)', () => {
    const withComment = productHtml.replaceAll(' (גרם)</div>', '<!-- --> (גרם)</div>').replaceAll('נתרן (מ״ג)', 'נתרן<!-- --> (מ״ג)');
    assert.notEqual(withComment, productHtml);
    for (const html of [withComment, productHtml.replaceAll(' (גרם)</div>', '<span> (גרם)</span></div>')]) {
      const out = parseFoodiepediaProduct(html, PRODUCT_URL);
      assert.equal(out.kind, 'item');
      if (out.kind !== 'item') return;
      assert.deepEqual(out.item.per100g, { calories: 374, protein: 34.1, carbs: 35.1, fat: 8.1 });
      assert.equal(out.details.nutrients.sugar_g, 2.6);
    }
  });

  it('keeps every nutrient tile plus ingredients, allergens, kosher, storage, origin, size and category path', () => {
    const out = parseFoodiepediaProduct(productHtml, PRODUCT_URL);
    assert.equal(out.kind, 'item');
    if (out.kind !== 'item') return;
    const d = out.details;
    assert.equal(d.catalogId, out.item.id);
    assert.deepEqual(d.nutrients, {
      calories_kcal: 374, protein_g: 34.1, carbs_g: 35.1, sugar_g: 2.6, fat_g: 8.1, sodium_mg: 150,
    });
    assert.equal(d.brand, 'תנובה');
    assert.equal(d.manufacturer, 'נוטרישן גרופ פי.אל.סי');
    assert.equal(d.originCountry, 'אנגליה');
    assert.equal(d.sizeText, '62 גרם');
    assert.equal(d.sizeGrams, 62);
    assert.equal(d.kosher, 'הרבנות הראשית לישראל');
    assert.equal(d.storage, 'להחזיק במקום קריר ויבש.');
    assert.deepEqual(d.categoryPath, ['ויטמינים ותוספים', 'פארם טבעי', 'ספורטאים']);
    assert.match(d.ingredients ?? '', /^תערובת חלבונים/);
    assert.deepEqual(d.allergensContain, ['גלוטן חיטה', 'גלוטן שיבולת שועל', 'גלוטן שיפון', 'גלוטן שעורה', 'חלב', 'סויה', 'סולפיט']);
    assert.ok(d.allergensMayContain.includes('בוטנים') && d.allergensMayContain.length === 9);
  });

  it('keeps unknown nutrient labels instead of dropping them', () => {
    const extra = productHtml.replace('מתוכן סוכר (גרם)', 'אומגה 3 (מ״ג)');
    const out = parseFoodiepediaProduct(extra, PRODUCT_URL);
    assert.equal(out.kind === 'item' && out.details.nutrients['אומגה 3_mg'], 2.6);
  });

  it('maps nutrient labels to stable keys', () => {
    assert.equal(nutrientKey('נתרן (מ״ג)'), 'sodium_mg');
    assert.equal(nutrientKey('קלוריות'), 'calories_kcal');
    assert.equal(nutrientKey('מתוכן סוכר (גרם)'), 'sugar_g');
    assert.equal(nutrientKey('שומן רווי (גרם)'), 'saturated_fat_g');
    assert.equal(nutrientKey('שומן (גרם)'), 'fat_g');
  });

  it('survives a page without the ingredients / facts sections', () => {
    const slim = productHtml.replace(/<section aria-labelledby="label-h"[\s\S]*?<\/section>/, '').replace(/<section aria-labelledby="facts-h"[\s\S]*?<\/section>/, '');
    const out = parseFoodiepediaProduct(slim, PRODUCT_URL);
    assert.equal(out.kind, 'item');
    if (out.kind === 'item') {
      assert.equal(out.details.ingredients, undefined);
      assert.deepEqual(out.details.allergensContain, []);
      assert.equal(out.details.brand, 'תנובה'); // still from JSON-LD
    }
  });

  it('treats a category / price-only page as no_nutrition', () => {
    assert.equal(parseFoodiepediaProduct(categoryHtml, 'https://foodiepedia.co.il/מחירים/קטגוריה/x/').kind, 'no_nutrition');
  });

  it('rejects impossible per-100g values (merged two-table label: 130 g carbs)', () => {
    const bad = productHtml.replace('>374<', '>636<').replace('>34.1<', '>48<').replace('>35.1<', '>130<');
    const out = parseFoodiepediaProduct(bad, PRODUCT_URL);
    assert.equal(out.kind, 'invalid');
    if (out.kind === 'invalid') assert.equal(out.barcode, '7290116936024');
  });

  it('rejects a nutrition block that is not explicitly per 100 g', () => {
    const out = parseFoodiepediaProduct(productHtml.replace('ל-100 גרם', 'למנה'), PRODUCT_URL);
    assert.deepEqual(out.kind === 'invalid' && out.reason, 'not_per_100g');
  });

  it('rejects a block with a missing macro label', () => {
    const out = parseFoodiepediaProduct(productHtml.replace('שומן (גרם)', 'משהו אחר'), PRODUCT_URL);
    assert.deepEqual(out.kind === 'invalid' && out.reason, 'missing_macro_labels');
  });

  it('recognises product URLs only (not manufacturer/chain/category/nutrient pages)', () => {
    assert.equal(foodiepediaBarcodeFromUrl(PRODUCT_URL), '7290116936024');
    assert.equal(isFoodiepediaProductUrl(PRODUCT_URL), true);
    assert.equal(isFoodiepediaProductUrl(encodeURI(PRODUCT_URL)), true);
    for (const u of [
      'https://foodiepedia.co.il/מחירים/יצרן/נוטרישן-גרופ/',
      'https://foodiepedia.co.il/מחירים/רשת/שופרסל/',
      'https://foodiepedia.co.il/ערכים-תזונתיים/קלוריות/',
      'https://evil.example/מחירים/x-7290116936024/',
    ]) {
      assert.equal(isFoodiepediaProductUrl(u), false, u);
    }
  });
});

const sitemap = (urls: string[]) =>
  `<?xml version="1.0"?><urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`;
const U = (n: number) => `https://foodiepedia.co.il/מחירים/מוצר-${n}-729011693${String(n).padStart(4, '0')}/`;

describe('foodiepedia crawl', () => {
  const noSleep = async () => {};

  it('is not wired into any Vercel-reachable scraper list', () => {
    assert.equal(ISRAELI_SCRAPERS.some((s) => String(s.meta.id) === 'foodiepedia'), false);
  });

  it('is not an approved host for live enrichment (/api/food/enrich must never fetch it)', () => {
    assert.equal('foodiepedia' in ALLOWED_SCRAPER_HOSTS, false);
    assert.equal(Object.values(ALLOWED_SCRAPER_HOSTS).flat().some((h) => /foodiepedia/.test(h)), false);
  });

  it('is not referenced by any Vercel route (src/app) or the worker entry', () => {
    const root = path.join(__dirname, '..', '..');
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]
      );
    const offenders = [...walk(path.join(root, 'app')), path.join(root, 'workers', 'catalogSyncEntry.ts')].filter((f) =>
      /foodiepedia/i.test(fs.readFileSync(f, 'utf8'))
    );
    assert.deepEqual(offenders, []);
  });

  it('stops immediately on the first 403 and does not retry', async () => {
    const calls: string[] = [];
    const state = emptyFoodiepediaState();
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3)]),
      state,
      delayMs: 0,
      sleep: noSleep,
      fetchPage: async (u) => (calls.push(u), { status: 403, text: 'Forbidden' }),
      onItem: () => assert.fail('no item expected'),
    });
    assert.equal(s.stopReason, 'blocked');
    assert.equal(calls.length, 1);
    assert.deepEqual(state.visited, {});
    assert.equal(s.pendingAfter, 3);
  });

  it('a TLS/DNS network error stops cleanly, saves progress and does not retry', async () => {
    const state = emptyFoodiepediaState();
    let calls = 0;
    let checkpoints = 0;
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3)]),
      state, delayMs: 0, sleep: noSleep,
      fetchPage: async () => {
        calls++;
        if (calls === 2) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } });
        return { status: 404, text: '' };
      },
      onItem: () => {},
      onCheckpoint: () => { checkpoints++; },
    });
    assert.equal(s.stopReason, 'network_error');
    assert.equal(calls, 2);
    assert.equal(s.gone, 1);
    assert.equal(Object.keys(state.visited).length, 1); // the failed page is not marked visited
    assert.ok(checkpoints >= 1);
    assert.equal(s.pendingAfter, 2);
  });

  it('a page that times out is skipped (never retried now) and the run continues', async () => {
    const state = emptyFoodiepediaState();
    const seen: string[] = [];
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3)]),
      state, delayMs: 0, sleep: noSleep,
      fetchPage: async (u) => {
        seen.push(u);
        if (u.endsWith('0001/')) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return { status: 404, text: '' };
      },
      onItem: () => {},
    });
    assert.equal(s.stopReason, 'done');
    assert.equal(s.timeouts, 1);
    assert.equal(s.gone, 2);
    assert.equal(seen.length, 3); // each page asked exactly once
    assert.equal(state.visited[U(1)].result, 'timeout');
    // a timed-out page is not asked again within a week, but is after that
    assert.equal(selectPendingFoodiepediaUrls(sitemap([U(1)]), state, Date.now()).length, 0);
    assert.equal(selectPendingFoodiepediaUrls(sitemap([U(1)]), state, Date.now() + 8 * 86_400_000).length, 1);
  });

  it('never stops because of timeouts by default: every page is asked once and the run finishes', async () => {
    let calls = 0;
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3), U(4), U(5)]),
      state: emptyFoodiepediaState(), delayMs: 0, sleep: noSleep,
      fetchPage: async () => {
        calls++;
        throw new DOMException('timeout', 'TimeoutError');
      },
      onItem: () => {},
    });
    assert.equal(calls, 5);
    assert.equal(s.stopReason, 'done');
    assert.equal(s.timeouts, 5);
    assert.equal(s.pendingAfter, 0);
  });

  it('slows down after consecutive timeouts (capped) and resets after a good page', async () => {
    const waits: number[] = [];
    let calls = 0;
    await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3), U(4), U(5), U(6)]),
      state: emptyFoodiepediaState(), delayMs: 4000,
      sleep: async (ms) => { waits.push(ms); },
      fetchPage: async () => {
        calls++;
        if (calls === 4) return { status: 404, text: '' };
        throw new DOMException('timeout', 'TimeoutError');
      },
      onItem: () => {},
    });
    // before page 2..6: after T -> 4000+8000, after T T -> 4000+16000, after T T T -> 4000+32000,
    // after the good page the extra wait resets, after the next T it starts again at 4000+8000
    assert.deepEqual(waits, [12_000, 20_000, 36_000, 4_000, 12_000]);
  });

  it('the stop-after-timeouts option still works when explicitly asked for', async () => {
    let calls = 0;
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3), U(4), U(5)]),
      state: emptyFoodiepediaState(), delayMs: 0, sleep: noSleep,
      maxConsecutiveTimeouts: 3,
      fetchPage: async () => {
        calls++;
        throw new DOMException('timeout', 'TimeoutError');
      },
      onItem: () => {},
    });
    assert.equal(calls, 3);
    assert.equal(s.stopReason, 'network_error');
    assert.equal(s.pendingAfter, 2);
  });

  it('a successful page resets the consecutive-timeout counter', async () => {
    let calls = 0;
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3), U(4), U(5)]),
      state: emptyFoodiepediaState(), delayMs: 0, sleep: noSleep,
      fetchPage: async () => {
        calls++;
        if (calls === 3) return { status: 404, text: '' };
        throw new DOMException('timeout', 'TimeoutError');
      },
      onItem: () => {},
    });
    assert.equal(s.stopReason, 'done'); // T T ok T T: never 3 in a row
    assert.equal(s.timeouts, 4);
  });

  it('HTTP 500 on one page is skipped like a timeout (not a stop); 503 still stops', async () => {
    const state = emptyFoodiepediaState();
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3)]),
      state, delayMs: 0, sleep: noSleep,
      fetchPage: async (u) => (u.endsWith('0001/') ? { status: 500, text: 'err' } : { status: 404, text: '' }),
      onItem: () => {},
    });
    assert.equal(s.stopReason, 'done');
    assert.equal(s.httpErrors, 1);
    assert.equal(s.gone, 2);
    assert.equal(state.visited[U(1)].result, 'http_error');
    assert.equal(selectPendingFoodiepediaUrls(sitemap([U(1)]), state, Date.now()).length, 0);

    const overloaded = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2)]), state: emptyFoodiepediaState(), delayMs: 0, sleep: noSleep,
      fetchPage: async () => ({ status: 503, text: '' }),
      onItem: () => {},
    });
    assert.equal(overloaded.stopReason, 'server_error');
    assert.equal(overloaded.requests, 1);
  });

  it('stops on 429 and on 5xx', async () => {
    for (const [status, reason] of [[429, 'blocked'], [503, 'server_error']] as const) {
      const s = await runFoodiepediaCrawl({
        sitemapXml: sitemap([U(1), U(2)]),
        state: emptyFoodiepediaState(),
        delayMs: 0,
        sleep: noSleep,
        fetchPage: async () => ({ status, text: '' }),
        onItem: () => {},
      });
      assert.equal(s.stopReason, reason);
      assert.equal(s.requests, 1);
    }
  });

  it('records results, resumes, and skips already-visited pages', async () => {
    const state = emptyFoodiepediaState();
    const items: string[] = [];
    const xml = sitemap([U(1), U(2), U(3)]);
    const fetchPage = async (u: string) => {
      if (u.endsWith('0001/')) return { status: 200, text: productHtml };
      if (u.endsWith('0002/')) return { status: 200, text: categoryHtml };
      return { status: 404, text: '' };
    };
    const first = await runFoodiepediaCrawl({
      sitemapXml: xml, state, delayMs: 0, sleep: noSleep, fetchPage, maxRequests: 2,
      onItem: (i) => { items.push(i.id); },
    });
    assert.equal(first.stopReason, 'max_requests');
    assert.equal(first.requests, 2);
    assert.equal(first.pendingAfter, 1);

    const second = await runFoodiepediaCrawl({
      sitemapXml: xml, state, delayMs: 0, sleep: noSleep, fetchPage,
      onItem: (i) => { items.push(i.id); },
    });
    assert.equal(second.requests, 1);
    assert.equal(second.gone, 1);
    assert.equal(second.stopReason, 'done');
    assert.equal(items.length, 1);
    assert.equal(selectPendingFoodiepediaUrls(xml, state, Date.now()).length, 0);
  });

  it('re-checks pages only after the recheck window', () => {
    const state = emptyFoodiepediaState();
    const now = Date.now();
    state.visited[U(1)] = { at: new Date(now - 10 * 86_400_000).toISOString(), result: 'item' };
    state.visited[U(2)] = { at: new Date(now - 200 * 86_400_000).toISOString(), result: 'item' };
    const pending = selectPendingFoodiepediaUrls(sitemap([U(1), U(2), U(3)]), state, now, 90);
    assert.deepEqual(pending, [U(2), U(3)]);
  });

  it('honours a deadline', async () => {
    let t = 1_000;
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([U(1), U(2), U(3)]),
      state: emptyFoodiepediaState(),
      delayMs: 0, sleep: noSleep,
      now: () => (t += 500),
      deadlineMs: 2_100,
      fetchPage: async () => ({ status: 404, text: '' }),
      onItem: () => {},
    });
    assert.equal(s.stopReason, 'deadline');
    assert.ok(s.requests < 3);
  });

  it('sample mode visits N pages spread evenly over the whole list and keeps the pending count honest', async () => {
    const urls = Array.from({ length: 100 }, (_, i) => U(i + 1));
    assert.deepEqual(evenlySpaced([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5), [1, 3, 5, 7, 9]);
    assert.equal(evenlySpaced([1, 2, 3], 10).length, 3);
    const seen: string[] = [];
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap(urls), state: emptyFoodiepediaState(), delayMs: 0, sleep: noSleep, sample: 4,
      fetchPage: async (u) => (seen.push(u), { status: 404, text: '' }),
      onItem: () => {},
    });
    assert.equal(seen.length, 4);
    assert.ok(seen[3].includes(String(urls[75].match(/\d{13}/)![0])), 'last sampled page is ~3/4 through the list');
    assert.equal(s.pendingAfter, 96);
    assert.equal(s.stopReason, 'done');
  });

  it('the CLI stops only after 500 consecutive timeouts', () => {
    assert.equal(FOODIEPEDIA_DEFAULT_STOP_AFTER_TIMEOUTS, 500);
  });

  it('exposes a hard minimum delay of 3 s for the CLI', () => {
    assert.equal(FOODIEPEDIA_MIN_DELAY_MS, 3000);
  });
});

describe('foodiepedia import', () => {
  const sample = () => {
    const out = parseFoodiepediaProduct(productHtml, PRODUCT_URL);
    assert.equal(out.kind, 'item');
    if (out.kind !== 'item') throw new Error('unreachable');
    return { item: out.item, details: out.details };
  };

  it('parses JSONL, drops malformed/foreign lines and keeps the last line per id', () => {
    const a = sample();
    const b = { ...a, item: { ...a.item, name: 'שם חדש' } };
    const raw = [JSON.stringify(a), 'not json', JSON.stringify({ item: { id: 'x', sourceSiteId: 'victory' }, details: {} }), JSON.stringify(b), ''].join('\n');
    const { lines, skipped } = parseFoodiepediaJsonl(raw);
    assert.equal(lines.length, 1);
    assert.equal(skipped, 2);
    assert.equal(lines[0].item.name, 'שם חדש');
  });

  it('writes items then details in batches and stops on the first failure', async () => {
    const l = sample();
    const lines = Array.from({ length: 5 }, (_, i) => ({
      item: { ...l.item, id: `foodiepedia-${i}` },
      details: { ...l.details, catalogId: `foodiepedia-${i}` },
    }));
    const order: string[] = [];
    const ok = await importFoodiepediaLines(lines, {
      saveItems: async (xs) => (order.push(`items${xs.length}`), { ok: true, savedCount: xs.length }),
      saveDetails: async (xs) => (order.push(`details${xs.length}`), { ok: true, saved: xs.length }),
    }, 2);
    assert.deepEqual(order, ['items2', 'details2', 'items2', 'details2', 'items1', 'details1']);
    assert.deepEqual(ok, { items: 5, details: 5 });

    let n = 0;
    const bad = await importFoodiepediaLines(lines, {
      saveItems: async (xs) => (++n === 2 ? { ok: false, savedCount: 0, error: 'boom' } : { ok: true, savedCount: xs.length }),
      saveDetails: async (xs) => ({ ok: true, saved: xs.length }),
    }, 2);
    assert.equal(bad.error, 'boom');
    assert.equal(bad.items, 2);
  });
});

describe('foodiepedia calories-only pages and Israeli-first ordering', () => {
  // real shape from the first 20 pages: the nutrition grid has the calories tile only
  const caloriesOnly = productHtml
    .replace(/<div class="overflow-hidden[^>]*>(?:(?!<div class="overflow-hidden)[\s\S])*?(?:חלבון|פחמימות|סוכר|שומן|נתרן)[^<]*<\/div><\/div><\/div>/g, '');

  it('a calories-only page is partial: not an item, not a review-queue row', () => {
    const out = parseFoodiepediaProduct(caloriesOnly, PRODUCT_URL);
    assert.equal(out.kind, 'partial');
    if (out.kind !== 'partial') return;
    assert.deepEqual(out.extractedMacros, { calories: 374, protein: undefined, carbs: undefined, fat: undefined });
    assert.equal(out.barcode, '7290116936024');
    assert.equal(out.details.manufacturer, 'נוטרישן גרופ פי.אל.סי');
  });

  it('some-but-not-all macros still goes to the review queue', () => {
    const noFat = productHtml.replace('שומן (גרם)', 'משהו אחר');
    assert.equal(parseFoodiepediaProduct(noFat, PRODUCT_URL).kind, 'invalid');
  });

  it('crawl routes partial pages to onPartial and records them', async () => {
    const got: string[] = [];
    const state = emptyFoodiepediaState();
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([PRODUCT_URL]),
      state, delayMs: 0, sleep: async () => {},
      fetchPage: async () => ({ status: 200, text: caloriesOnly }),
      onItem: () => assert.fail('not an item'),
      onRejected: () => assert.fail('not a review row'),
      onPartial: (p) => { got.push(p.id); },
    });
    assert.deepEqual(got, ['foodiepedia-7290116936024']);
    assert.equal(s.partial, 1);
    assert.equal(state.visited[PRODUCT_URL].result, 'partial');
  });

  it('crawls Israeli barcodes (729...) first, keeping order inside each group', () => {
    const f = (b: string, n: string) => `https://foodiepedia.co.il/מחירים/${n}-${b}/`;
    const urls = [f('11182700954', 'a'), f('1220000750166', 'b'), f('7290000000011', 'c'), f('7290000000028', 'd')];
    assert.deepEqual(selectPendingFoodiepediaUrls(sitemap(urls), emptyFoodiepediaState(), Date.now()), [urls[2], urls[3], urls[0], urls[1]]);
  });

  it('strips invisible bidi marks and does not call ml/litre sizes grams', () => {
    const html = productHtml
      .replace('>תנובה<', '>תנובה\u200f<')
      .replace('62 גרם', '360 מ"ל');
    const out = parseFoodiepediaProduct(html, PRODUCT_URL);
    assert.equal(out.kind, 'item');
    if (out.kind !== 'item') return;
    assert.equal(out.details.brand, 'תנובה');
    assert.equal(out.details.sizeText, '360 מ"ל');
    assert.equal(out.details.sizeGrams, undefined);
  });

  it('partial.jsonl round trip feeds the barcode-identity queue input', () => {
    const out = parseFoodiepediaProduct(caloriesOnly, PRODUCT_URL);
    assert.equal(out.kind, 'partial');
    if (out.kind !== 'partial') return;
    const { rows, skipped } = parseFoodiepediaPartialJsonl([JSON.stringify(out), 'bad'].join('\n'));
    assert.equal(rows.length, 1);
    assert.equal(skipped, 1);
    const id = partialToIdentity(rows[0]);
    assert.equal(id.barcode, '7290116936024');
    assert.equal(id.source, 'foodiepedia');
  });
});

describe('foodiepedia rejected products + admin review', () => {
  // the real merged-label case: pancake + syrup tables summed on the page (barcode 7290020398765)
  const merged = productHtml.replace('>374<', '>636<').replace('>34.1<', '>48<').replace('>35.1<', '>130<');

  it('keeps a rejected page with everything the reviewer needs', () => {
    const out = parseFoodiepediaProduct(merged, PRODUCT_URL);
    assert.equal(out.kind, 'invalid');
    if (out.kind !== 'invalid') return;
    assert.equal(out.reason, 'invalid_macro_values');
    assert.equal(out.id, 'foodiepedia-7290116936024');
    assert.deepEqual(out.extractedMacros, { calories: 636, protein: 48, carbs: 130, fat: 8.1 });
    assert.ok(out.rawNutritionRows.some((r) => r.label.startsWith('נתרן') && r.valueText === '150'));
    assert.equal(out.details.catalogId, out.id);
    assert.equal(out.details.manufacturer, 'נוטרישן גרופ פי.אל.סי');
  });

  it('the crawl hands every rejected page to onRejected and still records it as visited', async () => {
    const got: string[] = [];
    const state = emptyFoodiepediaState();
    const url = PRODUCT_URL;
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap([url]),
      state,
      delayMs: 0,
      sleep: async () => {},
      fetchPage: async () => ({ status: 200, text: merged }),
      onItem: () => assert.fail('must not be imported'),
      onRejected: (r) => { got.push(r.id); },
    });
    assert.deepEqual(got, ['foodiepedia-7290116936024']);
    assert.equal(s.invalid, 1);
    assert.equal(state.visited[url].result, 'invalid');
  });

  it('round-trips rejected.jsonl into queue rows (last line per id wins)', () => {
    const out = parseFoodiepediaProduct(merged, PRODUCT_URL);
    assert.equal(out.kind, 'invalid');
    if (out.kind !== 'invalid') return;
    const raw = [JSON.stringify(out), 'garbage', JSON.stringify({ ...out, name: 'שם מעודכן' }), JSON.stringify({ kind: 'invalid', id: 'victory-1', name: 'x' })].join('\n');
    const { rows, skipped } = parseFoodiepediaRejectedJsonl(raw);
    assert.equal(rows.length, 1);
    assert.equal(skipped, 2);
    const q = rejectedToQueueRow(rows[0]);
    assert.equal(q.sourceSiteId, 'foodiepedia');
    assert.equal(q.name, 'שם מעודכן');
    assert.equal(q.reason, 'invalid_macro_values');
  });

  const entry: CatalogReviewEntry = {
    id: 'foodiepedia-7290116936024', sourceSiteId: 'foodiepedia', sourceUrl: PRODUCT_URL, barcode: '7290116936024',
    name: 'פרוטאין מקס זוג פנקייק', brand: 'פרוטאין מקס', reason: 'invalid_macro_values', extracted: {}, rawRows: [], status: 'pending',
  };

  it('approval accepts only plausible per-100g values', () => {
    assert.equal(parseApproveMacros({ calories: 636, protein: 48, carbs: 130, fat: 4.7 }), null);
    assert.equal(parseApproveMacros({ calories: 316, protein: 48, carbs: 58, fat: '' }), null);
    assert.equal(parseApproveMacros({ calories: 'abc', protein: 1, carbs: 1, fat: 1 }), null);
    assert.equal(parseApproveMacros(null), null);
    assert.deepEqual(parseApproveMacros({ calories: '316', protein: '48', carbs: '58', fat: '4.7' }), {
      calories: 316, protein: 48, carbs: 58, fat: 4.7,
    });
  });

  it('builds a catalog item keeping the id, barcode, brand and source', () => {
    const item = buildApprovedCatalogItem(entry, { calories: 316, protein: 48, carbs: 58, fat: 4.7 });
    assert.ok(item);
    assert.equal(item.id, 'foodiepedia-7290116936024');
    assert.equal(item.barcode, '7290116936024');
    assert.equal(item.brand, 'פרוטאין מקס');
    assert.equal(item.sourceSiteId, 'foodiepedia');
    assert.equal(item.sourceUrl, PRODUCT_URL);
  });

  it('flags calories that do not match the macros (warning only)', () => {
    assert.equal(macroCalorieMismatch({ calories: 316, protein: 48, carbs: 58, fat: 4.7 }), true); // 4*48+4*58+9*4.7 = 466
    assert.equal(macroCalorieMismatch({ calories: 466, protein: 48, carbs: 58, fat: 4.7 }), false);
  });
});

describe('foodiepedia nutrition encyclopedia (/product/<slug>/)', () => {
  const pasta = fx('foodiepedia-encyclopedia-pasta.html');
  const brownies = fx('foodiepedia-encyclopedia-brownies.html');
  const PASTA_URL = 'https://foodiepedia.co.il/product/פסטה-פוסילי/';
  const BROWNIES_URL = 'https://foodiepedia.co.il/product/חטיפי-בראוניז-פקאן/';

  it('recognises only /product/<slug>/ pages', () => {
    assert.equal(isFoodiepediaEncyclopediaUrl(PASTA_URL), true);
    assert.equal(isFoodiepediaEncyclopediaUrl('https://foodiepedia.co.il/product/%D7%A4%D7%A1%D7%98%D7%94/'), true);
    for (const u of [
      'https://foodiepedia.co.il/product/',
      'https://foodiepedia.co.il/product/a/b/',
      'https://foodiepedia.co.il/company/x/',
      'https://foodiepedia.co.il/מחירים/מוצר-7290116936024/',
      'https://evil.example/product/x/',
    ]) assert.equal(isFoodiepediaEncyclopediaUrl(u), false, u);
  });

  it('parses a full page: macros, extra nutrients, servings, ingredients, chips', () => {
    const out = parseFoodiepediaEncyclopediaPage(pasta, PASTA_URL);
    assert.equal(out.kind, 'item');
    if (out.kind !== 'item') return;
    assert.equal(out.item.id, 'foodiepedia-p-פסטה-פוסילי');
    assert.equal(out.item.name, 'פסטה פוסילי');
    assert.equal(out.item.brand, 'מוטלו');
    assert.equal(out.item.barcode, undefined);
    assert.deepEqual(out.item.per100g, { calories: 354, protein: 11, carbs: 74, fat: 1.1 });
    assert.ok(out.item.units?.some((u) => u.grams === 500));
    assert.ok(out.item.units?.some((u) => u.grams === 50));
    assert.deepEqual(out.details.nutrients, {
      calories_kcal: 354, protein_g: 11, carbs_g: 74, sugar_g: 2.4, fiber_g: 2, fat_g: 1.1, sodium_mg: 5,
    });
    assert.equal(out.details.originCountry, 'תורכיה');
    assert.equal(out.details.sizeGrams, 500);
    assert.match(out.details.kosher ?? '', /פרווה/);
    assert.match(out.details.kosher ?? '', /חתם סופר/);
    assert.match(out.details.ingredients ?? '', /סמולינה/);
  });

  it('keeps saturated fat and cholesterol (nothing dropped)', () => {
    const out = parseFoodiepediaEncyclopediaPage(brownies, BROWNIES_URL);
    assert.equal(out.kind, 'item');
    if (out.kind !== 'item') return;
    assert.deepEqual(out.item.per100g, { calories: 392, protein: 4.4, carbs: 55, fat: 17.3 });
    assert.equal(out.details.nutrients.saturated_fat_g, 1.5);
    assert.equal(out.details.nutrients.cholesterol_mg, 0.5);
    assert.equal(out.details.nutrients.sugar_g, 42);
    assert.equal(out.details.brand, 'ממה חטיפים');
  });

  it('a page whose basis is not 100 g goes to review, never into the catalog', () => {
    const ml = pasta.replace('מחושב ל-100 גרם', 'מחושב ל-100 מ"ל');
    const out = parseFoodiepediaEncyclopediaPage(ml, PASTA_URL);
    assert.equal(out.kind, 'invalid');
    if (out.kind === 'invalid') assert.equal(out.reason, 'not_per_100g');
  });

  it('a slider that does not start at 100 is rejected', () => {
    const odd = pasta.replace(/(בחרו כמות[\s\S]{0,600}?)value="100"/, '$1value="250"');
    assert.equal(parseFoodiepediaEncyclopediaPage(odd, PASTA_URL).kind, 'invalid');
  });

  it('missing fat row -> review; impossible values -> review; no table -> no_nutrition', () => {
    const noFat = pasta.replaceAll('font-medium">שומנים<', 'font-medium">משהו אחר<');
    const a = parseFoodiepediaEncyclopediaPage(noFat, PASTA_URL);
    assert.equal(a.kind, 'invalid');
    if (a.kind === 'invalid') assert.equal(a.reason, 'missing_macro_labels');
    const bad = pasta.replaceAll('<span class="num">74</span>', '<span class="num">740</span>');
    const b = parseFoodiepediaEncyclopediaPage(bad, PASTA_URL);
    assert.equal(b.kind, 'invalid');
    assert.equal(parseFoodiepediaEncyclopediaPage('<html><body>nothing</body></html>', PASTA_URL).kind, 'no_nutrition');
    assert.equal(parseFoodiepediaEncyclopediaPage(pasta, 'https://foodiepedia.co.il/search/').kind, 'no_nutrition');
  });

  it('the nutrient label map handles the plural/short forms used on this site', () => {
    assert.equal(nutrientKey('חלבונים (ג\')'), 'protein_g');
    assert.equal(nutrientKey('שומנים (ג\')'), 'fat_g');
    assert.equal(nutrientKey('מתוכם רווי (ג\')'), 'saturated_fat_g');
    assert.equal(nutrientKey('נתרן (מ"ג)'), 'sodium_mg');
  });

  it('crawl in encyclopedia mode visits only /product/ URLs, in sitemap order, and routes outcomes', async () => {
    const urls = [PASTA_URL, BROWNIES_URL, 'https://foodiepedia.co.il/מחירים/מוצר-1-7290116930001/'];
    const pages: Record<string, string> = { [encodeURI(PASTA_URL)]: pasta, [encodeURI(BROWNIES_URL)]: brownies };
    const asked: string[] = [];
    const ids: string[] = [];
    const state = emptyFoodiepediaState();
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap(urls), state, mode: 'encyclopedia', delayMs: 0, sleep: async () => {},
      fetchPage: async (u) => { asked.push(u); return { status: 200, text: pages[u] ?? '' }; },
      onItem: (item) => { ids.push(item.id); },
    });
    assert.equal(s.stopReason, 'done');
    assert.equal(s.items, 2);
    assert.deepEqual(asked, [encodeURI(PASTA_URL), encodeURI(BROWNIES_URL)]);
    assert.equal(ids.length, 2);
    assert.equal(s.pendingAfter, 0);
  });

  it('default library mode is still the price pages (existing behaviour unchanged)', () => {
    const pending = selectPendingFoodiepediaUrls(sitemap([PASTA_URL, U(1)]), emptyFoodiepediaState(), Date.now());
    assert.deepEqual(pending, [U(1)]);
    const enc = selectPendingFoodiepediaUrls(sitemap([PASTA_URL, U(1)]), emptyFoodiepediaState(), Date.now(), 90, 'encyclopedia');
    assert.deepEqual(enc, [PASTA_URL]);
  });
});

describe('foodiepedia connectivity check', () => {
  const timeoutErr = () => new DOMException('timeout', 'TimeoutError');
  const urls = [1, 2, 3, 4, 5, 6].map(U);

  it('offline: after 3 timeouts in a row it stops and forgets them (retried next run)', async () => {
    const state = emptyFoodiepediaState();
    let probes = 0;
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap(urls), state, delayMs: 0, sleep: async () => {},
      fetchPage: async () => { throw timeoutErr(); },
      checkConnection: async () => { probes++; return false; },
      onItem: () => {},
    });
    assert.equal(s.stopReason, 'network_error');
    assert.equal(s.requests, 3);
    assert.equal(s.timeouts, 0);
    assert.equal(probes, 1);
    assert.deepEqual(state.visited, {});
    assert.equal(s.pendingAfter, 6);
  });

  it('online but pages hang: timeouts stay recorded and the crawl continues', async () => {
    const state = emptyFoodiepediaState();
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap(urls), state, delayMs: 0, sleep: async () => {},
      fetchPage: async () => { throw timeoutErr(); },
      checkConnection: async () => true,
      onItem: () => {},
    });
    assert.equal(s.stopReason, 'done');
    assert.equal(s.timeouts, 6);
    assert.equal(Object.keys(state.visited).length, 6);
  });

  it('a good page between timeouts resets the count: no probe', async () => {
    let probes = 0;
    let n = 0;
    await runFoodiepediaCrawl({
      sitemapXml: sitemap(urls), state: emptyFoodiepediaState(), delayMs: 0, sleep: async () => {},
      fetchPage: async () => { n++; if (n % 3 === 0) return { status: 404, text: '' }; throw timeoutErr(); },
      checkConnection: async () => { probes++; return false; },
      onItem: () => {},
    });
    assert.equal(probes, 0);
  });
});

describe('foodiepedia crawl: a page that makes the parser throw', () => {
  it('is recorded as parse_error and skipped; the run continues and does not crash', async () => {
    const state = emptyFoodiepediaState();
    const urls = [1, 2, 3].map(U);
    const bad = { toString() { throw new Error('boom'); } };
    const s = await runFoodiepediaCrawl({
      sitemapXml: sitemap(urls), state, delayMs: 0, sleep: async () => {},
      // a non-string body makes String methods in the parser throw
      fetchPage: async () => ({ status: 200, text: bad as unknown as string }),
      onItem: () => {},
    });
    assert.equal(s.stopReason, 'done');
    assert.equal(s.parseErrors, 3);
    assert.equal(state.visited[U(1)].result, 'parse_error');
    assert.equal(s.pendingAfter, 0);
  });
});

describe('foodiepedia incremental updates (sitemap lastmod)', () => {
  const A = 'https://foodiepedia.co.il/product/א/';
  const B = 'https://foodiepedia.co.il/product/ב/';
  const C = 'https://foodiepedia.co.il/product/ג/';
  const xml = (m: Record<string, string>) =>
    `<urlset>${Object.entries(m).map(([u, l]) => `<url><loc>${u}</loc><lastmod>${l}</lastmod></url>`).join('')}</urlset>`;
  const now = Date.parse('2027-03-01T00:00:00Z');
  const state = () => ({
    version: 1 as const,
    visited: {
      [A]: { at: '2026-12-03T00:00:00Z', result: 'item' as const },
      [B]: { at: '2026-12-03T00:00:00Z', result: 'item' as const },
    },
  });

  it('only new pages and pages changed after our visit are fetched again', () => {
    const pending = selectPendingFoodiepediaUrls(
      xml({ [A]: '2026-11-01T00:00:00Z', [B]: '2027-02-10T00:00:00Z', [C]: '2023-01-01T00:00:00Z' }),
      state(), now, 90, 'encyclopedia'
    );
    assert.deepEqual(pending, [B, C]);
  });

  it('pages without lastmod are not re-fetched before the yearly backstop', () => {
    const noLm = `<urlset><url><loc>${A}</loc></url></urlset>`;
    assert.deepEqual(selectPendingFoodiepediaUrls(noLm, state(), now, 90, 'encyclopedia'), []);
    assert.deepEqual(selectPendingFoodiepediaUrls(noLm, state(), Date.parse('2028-01-01T00:00:00Z'), 90, 'encyclopedia'), [A]);
  });

  it('price mode keeps the age rule', () => {
    const u = U(1);
    const st = { version: 1 as const, visited: { [u]: { at: '2026-12-03T00:00:00Z', result: 'item' as const } } };
    assert.deepEqual(selectPendingFoodiepediaUrls(sitemap([u]), st, Date.parse('2027-04-01T00:00:00Z'), 90), [u]);
    assert.deepEqual(selectPendingFoodiepediaUrls(sitemap([u]), st, Date.parse('2026-12-10T00:00:00Z'), 90), []);
  });
});

describe('foodiepedia calories-only pages: details are kept, never a catalog food', () => {
  it('importPartialDetails saves details in batches and stops on the first failure', async () => {
    const mk = (i: number) => ({ details: { catalogId: `foodiepedia-72900000000${i}` } }) as never;
    const seen: number[] = [];
    const ok = await importPartialDetails([mk(1), mk(2), mk(3)], {
      saveDetails: async (d) => { seen.push(d.length); return { ok: true, saved: d.length }; },
    }, 2);
    assert.deepEqual(seen, [2, 1]);
    assert.equal(ok.details, 3);
    const bad = await importPartialDetails([mk(1), mk(2), mk(3)], {
      saveDetails: async () => ({ ok: false, saved: 0, error: 'db down' }),
    }, 2);
    assert.equal(bad.error, 'db down');
    assert.equal(bad.details, 0);
  });
});

describe('foodiepedia zero-calorie products (teas, baking powder)', () => {
  const pasta = fx('foodiepedia-encyclopedia-pasta.html');
  const URL_ = 'https://foodiepedia.co.il/product/פסטה-פוסילי/';
  const zero = ['354', '11', '74', '1.1'].reduce((h, n) => h.replaceAll(`<span class="num">${n}</span>`, '<span class="num">0</span>'), pasta);

  it('an explicit 0/0/0/0 table is a real item, not a rejection', () => {
    const out = parseFoodiepediaEncyclopediaPage(zero, URL_);
    assert.equal(out.kind, 'item');
    if (out.kind === 'item') assert.deepEqual(out.item.per100g, { calories: 0, protein: 0, carbs: 0, fat: 0 });
  });

  it('impossible values are still rejected', () => {
    const bad = pasta.replaceAll('<span class="num">74</span>', '<span class="num">740</span>');
    assert.equal(parseFoodiepediaEncyclopediaPage(bad, URL_).kind, 'invalid');
  });

  it('rejected rows that were accepted later are not queued again', () => {
    const rej = [{ id: 'foodiepedia-p-a' }, { id: 'foodiepedia-p-b' }];
    const lines = [{ item: { id: 'foodiepedia-p-a' } }] as never;
    assert.deepEqual(withoutImportedIds(rej, lines), [{ id: 'foodiepedia-p-b' }]);
  });
});

describe('review queue: missing vs unreliable values', () => {
  it('tells an absent value from an impossible one, per field', () => {
    const r = classifyReviewFields({ calories: 228, protein: 764, carbs: 49.3, fat: undefined });
    assert.deepEqual(r.calories, { state: 'ok' });
    assert.deepEqual(r.protein, { state: 'implausible', value: 764 });
    assert.deepEqual(r.carbs, { state: 'ok' });
    assert.deepEqual(r.fat, { state: 'missing' });
  });

  it('null / NaN / missing object are "missing"; negatives and kcal > 950 are implausible', () => {
    const r = classifyReviewFields({ calories: 1200, protein: -1, carbs: null, fat: Number.NaN });
    assert.deepEqual(r.calories, { state: 'implausible', value: 1200 });
    assert.deepEqual(r.protein, { state: 'implausible', value: -1 });
    assert.equal(r.carbs.state, 'missing');
    assert.equal(r.fat.state, 'missing');
    assert.equal(classifyReviewFields(undefined).calories.state, 'missing');
  });
});

describe('review queue reason tags', () => {
  const pasta = fx('foodiepedia-encyclopedia-pasta.html');

  it('every reason has a label and is a known filter value', () => {
    assert.ok(REVIEW_REASONS.length >= 4);
    for (const r of REVIEW_REASONS) {
      assert.ok(REVIEW_REASON_LABELS[r].length > 0);
      assert.equal(isReviewReason(r), true);
    }
    assert.equal(isReviewReason('drop table'), false);
    assert.equal(isReviewReason(undefined), false);
  });

  it('every reason the encyclopedia parser really emits is a known tag', () => {
    const URL_ = 'https://foodiepedia.co.il/product/פסטה-פוסילי/';
    const cases = [
      pasta.replace('מחושב ל-100 גרם', 'מחושב ל-100 מ"ל'),
      pasta.replaceAll('font-medium">שומנים<', 'font-medium">אחר<'),
      pasta.replaceAll('<span class="num">74</span>', '<span class="num">740</span>'),
    ];
    const seen = new Set<string>();
    for (const html of cases) {
      const out = parseFoodiepediaEncyclopediaPage(html, URL_);
      assert.equal(out.kind, 'invalid');
      if (out.kind === 'invalid') {
        assert.equal(isReviewReason(out.reason), true, out.reason);
        seen.add(out.reason);
      }
    }
    assert.deepEqual([...seen].sort(), ['invalid_macro_values', 'missing_macro_labels', 'not_per_100g']);
  });

  it('a product without a readable name is tagged invalid_name', () => {
    const noName = pasta.replace(/"name":"פסטה פוסילי"/, '"name":"."').replace(/<h1([^>]*)>[^<]*<\/h1>/, '<h1$1>.</h1>');
    const out = parseFoodiepediaEncyclopediaPage(noName, 'https://foodiepedia.co.il/product/x/');
    assert.equal(out.kind, 'invalid');
    if (out.kind === 'invalid') assert.equal(out.reason, 'invalid_name');
  });
});

describe('foodiepedia duplicate merge before import', () => {
  const mk = (id: string, name: string, brand: string | undefined, m: [number, number, number, number], barcode?: string, url = 'https://foodiepedia.co.il/x/') => {
    const item = {
      id, name, ...(brand ? { brand } : {}), category: 'c', ...(barcode ? { barcode } : {}),
      per100g: { calories: m[0], protein: m[1], carbs: m[2], fat: m[3] },
      units: [{ label: '100 גרם', grams: 100 }], source: 'scraper', sourceSiteId: 'foodiepedia', sourceSiteName: 'פודיפדיה', sourceUrl: url,
    } as never;
    const details = {
      catalogId: id, sourceSiteId: 'foodiepedia', sourceUrl: url, ...(barcode ? { barcode } : {}),
      categoryPath: barcode ? ['יבשים', 'פסטה'] : [], allergensContain: [], allergensMayContain: [], nutrients: { calories_kcal: m[0] },
      ...(barcode ? { manufacturer: 'אסם' } : {}),
    } as never;
    return { item, details } as { item: import('@/types/nutrition').FoodCatalogItem; details: import('../scrapers/foodiepediaParser').FoodCatalogDetails };
  };
  const E = () => mk('foodiepedia-p-פסטה-פוסילי', 'פסטה פוסילי', 'מוטלו', [354, 11, 74, 1.1], undefined, 'https://foodiepedia.co.il/product/פסטה-פוסילי/');
  const N = () => mk('foodiepedia-7290000000017', 'פסטה פוסילי מוטלו 500 גרם', 'מוטלו', [354, 11, 74, 1.1], '7290000000017', 'https://foodiepedia.co.il/מחירים/x-7290000000017/');

  it('core name drops the brand and the size', () => {
    assert.equal(foodiepediaCoreName('פסטה פוסילי מוטלו 500 גרם', 'מוטלו'), 'פסטה פוסילי');
    assert.equal(foodiepediaCoreName('משקה 1.5 ליטר קולה', undefined), 'משקה קולה');
  });

  it('a price-page product that is clearly the /product/ product gets its barcode attached, no second row', () => {
    const r = mergeBarcodeDuplicates([E(), N()]);
    assert.equal(r.lines.length, 1);
    assert.deepEqual(r.merged.map((m) => [m.keptId, m.droppedId, m.barcode]), [['foodiepedia-p-פסטה-פוסילי', 'foodiepedia-7290000000017', '7290000000017']]);
    assert.equal(r.merged[0].kept.item.barcode, undefined, 'snapshot is the state BEFORE the merge');
    assert.equal(r.merged[0].dropped.item.name, 'פסטה פוסילי מוטלו 500 גרם');
    const l = r.lines[0];
    assert.equal(l.item.id, 'foodiepedia-p-פסטה-פוסילי');
    assert.equal(l.item.barcode, '7290000000017');
    assert.equal(l.item.name, 'פסטה פוסילי');
    assert.equal(l.details.catalogId, 'foodiepedia-p-פסטה-פוסילי');
    assert.equal(l.details.barcode, '7290000000017');
    assert.equal(l.details.manufacturer, 'אסם');
    assert.deepEqual(l.details.categoryPath, ['יבשים', 'פסטה']);
    assert.equal(l.details.sourceUrl, 'https://foodiepedia.co.il/product/פסטה-פוסילי/');
  });

  it('different brand, missing brand, or different macros are NOT merged', () => {
    const otherBrand = { ...N(), item: { ...N().item, brand: 'אחר' } };
    assert.equal(mergeBarcodeDuplicates([E(), otherBrand]).lines.length, 2);
    const noBrandN = mk('foodiepedia-1', 'פסטה פוסילי 500 גרם', undefined, [354, 11, 74, 1.1], '7290000000024');
    const noBrandE = mk('foodiepedia-p-x', 'פסטה פוסילי', undefined, [354, 11, 74, 1.1]);
    assert.equal(mergeBarcodeDuplicates([noBrandE, noBrandN]).lines.length, 2);
    const cookedN = mk('foodiepedia-7290000000031', 'פסטה פוסילי מוטלו', 'מוטלו', [142, 5, 29, 0.5], '7290000000031');
    assert.equal(mergeBarcodeDuplicates([E(), cookedN]).lines.length, 2);
  });

  it('ambiguous matches (two barcodes for one product) stay separate rows', () => {
    const N2 = mk('foodiepedia-7290000000024', 'פסטה פוסילי מוטלו 1 ק"ג', 'מוטלו', [354, 11, 74, 1.1], '7290000000024');
    const r = mergeBarcodeDuplicates([E(), N(), N2]);
    assert.equal(r.lines.length, 3);
    assert.equal(r.merged.length, 0);
    assert.equal(r.ambiguous, 2);
  });

  it('calories-only price pages add their barcode to the one matching /product/ row', () => {
    const P = (barcode: string, name = 'פסטה פוסילי מוטלו 500 גרם', cal = 354, brand: string | undefined = 'מוטלו') => ({ id: `foodiepedia-${barcode}`, name, brand, barcode, extractedMacros: { calories: cal } });
    const ok = attachBarcodesFromPartials([E()], [P('7290000000017')]);
    assert.deepEqual(ok.attached.map((a) => [a.itemId, a.barcode]), [['foodiepedia-p-פסטה-פוסילי', '7290000000017']]);
    assert.equal(ok.lines[0].item.barcode, '7290000000017');
    assert.equal(ok.lines[0].details.barcode, '7290000000017');
    assert.equal(ok.lines[0].item.per100g.calories, 354, 'macros are never taken from the partial');
    // different calories, other brand, no brand: nothing attached
    assert.equal(attachBarcodesFromPartials([E()], [P('7290000000017', undefined, 200)]).attached.length, 0);
    assert.equal(attachBarcodesFromPartials([E()], [P('7290000000017', undefined, 354, 'אחר')]).attached.length, 0);
    assert.equal(attachBarcodesFromPartials([E()], [P('7290000000017', undefined, 354, '')]).attached.length, 0);
    // two barcodes for one product, or a row that already has a barcode: ambiguous / untouched
    const two = attachBarcodesFromPartials([E()], [P('7290000000017'), P('7290000000024', 'פסטה פוסילי מוטלו 1 ק"ג')]);
    assert.equal(two.attached.length, 0);
    assert.equal(two.ambiguous, 2);
    assert.equal(attachBarcodesFromPartials([N()], [P('7290000000024')]).attached.length, 0);
  });

  it('a pair an admin undid is never merged again', () => {
    const r = mergeBarcodeDuplicates([E(), N()], new Set(['foodiepedia-p-פסטה-פוסילי|foodiepedia-7290000000017']));
    assert.equal(r.lines.length, 2);
    assert.equal(r.merged.length, 0);
  });

  it('is idempotent and never changes lines that have no counterpart', () => {
    const other = mk('foodiepedia-p-חלב', 'חלב 3%', 'תנובה', [60, 3, 5, 3]);
    const once = mergeBarcodeDuplicates([E(), N(), other]);
    assert.equal(once.lines.length, 2);
    const twice = mergeBarcodeDuplicates(once.lines);
    assert.deepEqual(twice.lines, once.lines);
    assert.equal(twice.merged.length, 0);
  });
});

describe('merge log: summaries and undo', () => {
  const side = (id: string, name: string, extra: object = {}) => ({
    item: { id, name, brand: 'מוטלו', per100g: { calories: 354, protein: 11, carbs: 74, fat: 1.1 }, units: [{ label: '100 גרם', grams: 100 }], sourceUrl: `https://foodiepedia.co.il/${id}/`, ...extra },
    details: { catalogId: id, sourceSiteId: 'foodiepedia', sourceUrl: `https://foodiepedia.co.il/${id}/`, categoryPath: [], allergensContain: [], allergensMayContain: [], nutrients: {} },
  });
  const entry = () =>
    ({
      id: 'k|d', status: 'applied', barcode: '7290000000017', kept: summarizeSide(side('k', 'פסטה')), dropped: summarizeSide(side('d', 'פסטה מוטלו 500 גרם')),
      keptSnapshot: side('k', 'פסטה'), droppedSnapshot: side('d', 'פסטה מוטלו 500 גרם', { barcode: '7290000000017' }),
    }) as never as Parameters<typeof undoCatalogMerge>[0];

  it('summarizeSide extracts what the card needs and tolerates a broken snapshot', () => {
    const s = summarizeSide(side('k', 'פסטה'));
    assert.deepEqual([s.id, s.name, s.brand, s.calories, s.protein, s.carbs, s.fat], ['k', 'פסטה', 'מוטלו', 354, 11, 74, 1.1]);
    assert.equal(summarizeSide(null).name, '');
    assert.equal(summarizeSide({ item: { id: 'x', per100g: { calories: 'a' } } }).calories, 0);
  });

  it('undo restores in a safe order: folded product back, then the kept row', async () => {
    const calls: string[] = [];
    const ok = { ok: true };
    const r = await undoCatalogMerge(entry(), {
      saveItems: async (i) => { calls.push(`items:${i[0].id}`); return ok; },
      saveDetails: async (d) => { calls.push(`details:${d[0].catalogId}`); return ok; },
      restoreKeptRow: async (id, bc) => { calls.push(`restore:${id}:${bc}`); return ok; },
      replaceKeptDetails: async (id) => { calls.push(`replace:${id}`); return ok; },
    });
    assert.equal(r.ok, true);
    assert.deepEqual(calls, ['items:d', 'details:d', 'restore:k:7290000000017', 'replace:k']);
  });

  it('a failing step stops the undo and reports it (nothing later runs)', async () => {
    const calls: string[] = [];
    const r = await undoCatalogMerge(entry(), {
      saveItems: async () => ({ ok: true }),
      saveDetails: async () => ({ ok: false, error: 'db down' }),
      restoreKeptRow: async () => { calls.push('restore'); return { ok: true }; },
      replaceKeptDetails: async () => { calls.push('replace'); return { ok: true }; },
    });
    assert.deepEqual(r, { ok: false, error: 'db down' });
    assert.deepEqual(calls, []);
  });

  it('status helpers', () => {
    assert.equal(isMergeStatus('undone'), true);
    assert.equal(isMergeStatus('x'), false);
    assert.deepEqual(MERGE_STATUSES, ['applied', 'confirmed', 'undone']);
  });
});

describe('admin list helpers (search term + paging)', () => {
  it('cleanSearchTerm removes characters that are special inside a PostgREST filter', async () => {
    const { cleanSearchTerm, pageCount } = await import('../adminListShared');
    assert.equal(cleanSearchTerm('  חלב   עיזים  '), 'חלב עיזים');
    assert.equal(cleanSearchTerm('a,b(c)"d\\e%f_g*h'), 'a b c d e f g h');
    assert.equal(cleanSearchTerm('   '), undefined);
    assert.equal(cleanSearchTerm(undefined), undefined);
    assert.equal(cleanSearchTerm('x'.repeat(200))?.length, 60);
    assert.equal(pageCount(0), 1);
    assert.equal(pageCount(10), 1);
    assert.equal(pageCount(11), 2);
    assert.equal(pageCount(221), 23);
  });
});
