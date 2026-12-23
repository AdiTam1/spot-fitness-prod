import { applyVerifiedOverridesSync, getVerifiedIndex, peekVerifiedIndex } from '@/lib/catalogVerifiedIndex';
import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import { ISRAELI_FOOD_CATALOG } from '@/data/israeliFoodCatalog';
import { AuthSessionUser, FoodCatalogItem, ScraperSourceId } from '@/types/nutrition';
import { barcodesEqual, isGtinLength, isValidGtinChecksum, normalizeBarcodeInput } from '@/lib/barcode';
import { lookupLiveBarcodeMatches, mergeNoExactSimilarTiers } from '@/lib/barcodeLookup';
import { isBarcodeAiDisabled } from '@/lib/barcodeAi';
import { getBarcodeIdentity, identityForClient, identitySeedItem } from '@/lib/barcodeIdentities';
import {
  aiKeyForBarcode,
  aiRowToCatalogItem,
  getAiLookup,
  isAiLookupFresh,
  listAiRows,
} from '@/lib/aiBarcodeStore';
import {
  findExactBarcodeMatchesDb,
  mergeExactMatches,
  persistLiveBarcodeMatches,
  stripInlineImages,
} from '@/lib/barcodeSearchServer';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { checkRateLimit, sanitizeText } from '@/lib/serverAuth';
import {
  buildRateLimitBlockedPayload,
  consumeRoleRateLimit,
  recordRateLimitTelemetry,
} from '@/lib/roleRateLimit';
import {
  isValidMacroSet,
  mergeUniqueUnits,
  normalizeFoodKey,
  normalizeFoodSearchQuery,
} from '@/lib/scrapers/helpers';
import {
  getDisplayBrandForFood,
  matchesBrandSelection,
} from '@/lib/foodBrands';
import {
  areDietaryAttributesCompatible,
  scoreSynonymTextMatch,
  normalizeSemanticQueryText,
  shouldEscalateToSemanticSearch,
} from '@/lib/foodSynonyms';
import { getSemanticSearchEnabledFast, getTraineeSavedMealTexts } from '@/lib/serverStore';
import { savedMealMatchesForSearch } from '@/lib/personalSemantic';
import {
  backfillFoodCatalogEmbeddingsBatch,
  getCachedQueryEmbeddingTextSql,
  getOrCreateQueryEmbeddingText,
} from '@/lib/supabase';
import {
  lookupBarcodeNeighborsUnified,
  persistCatalogItemsToDb,
  searchLiveScrapers,
  searchSqlAndCachedCatalog,
} from '@/lib/scrapers/scraperStore';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

function scoreMatch(
  item: FoodCatalogItem,
  qNorm: string,
  digitsQ: string,
  rawQuery = '',
  semanticEnabled = false
): number {
  const nameNorm = normalizeFoodKey(item.name);
  const brandNorm = normalizeFoodKey(item.brand || '');
  const catNorm = normalizeFoodKey(item.category || '');
  const lenPenalty = Math.min(10, Math.floor(Math.max(0, nameNorm.length - qNorm.length) / 7));
  const popularityBoost = Math.min(18, Math.round(Math.log1p(Math.max(0, item.pickCount || 0)) * 4));

  if (!qNorm && !digitsQ) return item.isPopular ? 30 + popularityBoost : 10 + popularityBoost;
  if (semanticEnabled && rawQuery && !areDietaryAttributesCompatible(rawQuery, item.name, item.category || '')) {
    return 0;
  }
  if (digitsQ.length >= 6 && item.barcode && item.barcode === digitsQ) return 130 + popularityBoost;
  if (nameNorm === qNorm) return 115 + popularityBoost;
  if (nameNorm.startsWith(`${qNorm} `)) return 96 - Math.min(4, Math.floor(lenPenalty / 2)) + popularityBoost;
  if (nameNorm.startsWith(qNorm)) return 90 - Math.min(4, Math.floor(lenPenalty / 2)) + popularityBoost;

  const paddedName = ` ${nameNorm} `;
  if (qNorm && paddedName.includes(` ${qNorm} `)) {
    return 84 - lenPenalty + popularityBoost;
  }

  const words = qNorm.split(/\s+/).filter((w) => w.length >= 2);
  if (words.length > 1 && words.every((w) => nameNorm.includes(w) || brandNorm.includes(w))) {
    return 76 - Math.min(8, lenPenalty) + popularityBoost;
  }

  if (qNorm && nameNorm.includes(qNorm)) return 64 - lenPenalty + popularityBoost;
  if (qNorm && brandNorm.includes(qNorm)) return 48 + popularityBoost;
  if (qNorm && catNorm.includes(qNorm)) return 32 + Math.floor(popularityBoost / 2);

  if (semanticEnabled && rawQuery) {
    const synBonus = scoreSynonymTextMatch(
      rawQuery,
      `${item.name} ${item.brand || ''} ${item.category || ''}`
    );
    if (synBonus > 0) {
      return synBonus - Math.floor(lenPenalty / 2) + popularityBoost;
    }
  }

  // תוצאות מה-Hybrid SQL RPC (שגיאות כתיב via pg_trgm, מוספיות עבריות via tsvector, או דמיון וקטורי RRF)
  if (item.sourceSiteId || item.source === 'moh' || item.source === 'openfoodfacts') {
    return (semanticEnabled ? 34 : 24) + popularityBoost;
  }
  if (semanticEnabled) {
    return 0;
  }
  return 0;
}

function mergeFoodMetadata(winner: FoodCatalogItem, fallback: FoodCatalogItem): FoodCatalogItem {
  const mergedUnits = mergeUniqueUnits(winner.units || [], fallback.units || []);
  const bestPickCount = Math.max(winner.pickCount || 0, fallback.pickCount || 0);
  return {
    ...winner,
    barcode: winner.barcode || fallback.barcode,
    brand: winner.brand || fallback.brand,
    sourceUrl: winner.sourceUrl || fallback.sourceUrl,
    units: mergedUnits,
    ...(bestPickCount > 0 ? { pickCount: bestPickCount } : {}),
  };
}

function collectTopBrandsFromItems(items: FoodCatalogItem[], limit = 18): string[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const b = getDisplayBrandForFood(item);
    if (!b) continue;
    counts.set(b, (counts.get(b) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'he'))
    .slice(0, limit)
    .map(([b]) => b);
}

function rankAndDedupeMatches(
  candidates: FoodCatalogItem[],
  qNorm: string,
  digitsQ: string,
  limit: number,
  interleaveBySource: boolean,
  brandFilter?: string,
  rawQuery = '',
  semanticEnabled = false
): Array<{ item: FoodCatalogItem; score: number }> {
  const scoredByKey = new Map<string, { item: FoodCatalogItem; score: number }>();

  for (const item of candidates) {
    if (brandFilter && brandFilter !== 'all' && !matchesBrandSelection(item, brandFilter)) {
      continue;
    }
    const score = scoreMatch(item, qNorm, digitsQ, rawQuery, semanticEnabled);
    if (score <= 0) continue;
    const key = `${normalizeFoodKey(item.name)}:${Math.round(item.per100g.calories)}`;
    const prev = scoredByKey.get(key);
    if (!prev) {
      scoredByKey.set(key, { item, score });
    } else if (score > prev.score) {
      scoredByKey.set(key, { item: mergeFoodMetadata(item, prev.item), score });
    } else {
      scoredByKey.set(key, { item: mergeFoodMetadata(prev.item, item), score: prev.score });
    }
  }

  const pool = Array.from(scoredByKey.values()).sort((a, b) => b.score - a.score);
  if (!interleaveBySource) {
    return pool.slice(0, limit);
  }

  const picked: Array<{ item: FoodCatalogItem; score: number }> = [];
  const usedIndices = new Set<number>();
  const countPerSource = new Map<string, number>();

  while (picked.length < limit && usedIndices.size < pool.length) {
    let bestIdx = -1;
    let bestEffective = -Infinity;

    for (let i = 0; i < pool.length && i < 160; i++) {
      if (usedIndices.has(i)) continue;
      const entry = pool[i];
      const srcKey = entry.item.sourceSiteId || entry.item.source || 'local';
      const seenCnt = countPerSource.get(srcKey) || 0;
      const effective = entry.score - seenCnt * 4;
      if (effective > bestEffective) {
        bestEffective = effective;
        bestIdx = i;
      }
    }

    if (bestIdx < 0) break;
    usedIndices.add(bestIdx);
    const chosen = pool[bestIdx];
    const srcKey = chosen.item.sourceSiteId || chosen.item.source || 'local';
    countPerSource.set(srcKey, (countPerSource.get(srcKey) || 0) + 1);
    picked.push(chosen);
  }

  return picked;
}

const LOCAL_CATALOG_BASE: FoodCatalogItem[] = ISRAELI_FOOD_CATALOG.map((item) => ({
  ...item,
  source: item.source || 'local',
  sourceSiteName: item.source === 'moh' ? 'משרד הבריאות' : 'מאגר SPOT מקומי',
}));

/** The built-in list with admin-verified values (the GET handler warms the index before any use). */
function localCatalogDecorated(): FoodCatalogItem[] {
  return applyVerifiedOverridesSync(LOCAL_CATALOG_BASE, peekVerifiedIndex());
}

function filterLocalCatalog(sourceFilter: string): FoodCatalogItem[] {
  const local = localCatalogDecorated();
  if (!sourceFilter || sourceFilter === 'all') return local;
  if (sourceFilter === 'local') {
    return local.filter((i) => !i.sourceSiteId && i.source !== 'moh');
  }
  if (sourceFilter === 'retail') {
    return local.filter((i) => i.source !== 'moh');
  }
  if (sourceFilter === 'moh_gov') {
    return local.filter((i) => i.source === 'moh');
  }
  return [];
}

const BARCODE_SIMILAR_LIMIT = 24;
const BARCODE_SIMILAR_SEMANTIC_BUDGET_MS = 700;
const SIZE_WORD_RE = /^(גרם|גרמים|גר|ג|מל|מיליליטר|ליטר|ל|קג|קילו|יח|יחידות|מארז)$/;

/** A short name-only query for a scanned product: brand, numbers and pack-size words removed. */
function seedSimilarityQuery(item: FoodCatalogItem): string {
  const brand = normalizeFoodKey(getDisplayBrandForFood(item) || '');
  let name = normalizeFoodSearchQuery(item.name);
  if (brand.length >= 2) name = name.replace(brand, ' ');
  return name
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !/^[0-9]+$/.test(t) && !SIZE_WORD_RE.test(t))
    .slice(0, 4)
    .join(' ');
}

/**
 * "Similar products" section of a barcode search: lexical match on the names of the exact
 * matches, plus semantic neighbours when semantic search is on. Never contains an exact match.
 * The semantic step has a small latency budget so it can not delay the exact section.
 */
async function buildSimilarForBarcode(opts: {
  exact: FoodCatalogItem[];
  code: string;
  session: AuthSessionUser;
  semanticEnabled: boolean;
  /** Name-only seeds (e.g. a barcode identity without nutrition values). */
  extraSeeds?: FoodCatalogItem[];
}): Promise<{ items: FoodCatalogItem[]; usedSemantic: boolean }> {
  const seeds = [...opts.exact.filter((i) => !i.incomplete), ...(opts.extraSeeds ?? [])].slice(0, 3);
  const queries = Array.from(new Set(seeds.map(seedSimilarityQuery).filter((q) => q.length >= 3)));
  if (queries.length === 0) return { items: [], usedSemantic: false };

  const lexical = await Promise.all(
    queries.map((q) =>
      searchSqlAndCachedCatalog({ query: q, sourceMode: 'all', limit: 24 }).catch(() => ({
        items: [] as FoodCatalogItem[],
      }))
    )
  );

  let semanticItems: FoodCatalogItem[] = [];
  if (opts.semanticEnabled) {
    const semanticTask = (async () => {
      const q = queries[0];
      let vec = await getCachedQueryEmbeddingTextSql(q);
      if (!vec) {
        const embedRl = await consumeRoleRateLimit(opts.session, 'food_search_embed');
        vec = (await getOrCreateQueryEmbeddingText(q, { allowGeminiCall: embedRl.allowed })).vectorText;
      }
      if (!vec) return [] as FoodCatalogItem[];
      const res = await searchSqlAndCachedCatalog({
        query: q,
        sourceMode: 'all',
        queryEmbeddingText: vec,
        semanticWeight: 1.0,
        limit: 24,
      });
      return res.usedSemanticRrf ? res.items : [];
    })().catch(() => [] as FoodCatalogItem[]);
    semanticItems = await Promise.race([
      semanticTask,
      new Promise<FoodCatalogItem[]>((resolve) =>
        setTimeout(() => resolve([]), BARCODE_SIMILAR_SEMANTIC_BUDGET_MS)
      ),
    ]);
  }

  const pool = [...localCatalogDecorated(), ...lexical.flatMap((r) => r.items), ...semanticItems];
  const exactIds = new Set(opts.exact.map((i) => i.id));
  const exactKeys = new Set(
    opts.exact.map((i) => `${normalizeFoodKey(i.name)}:${Math.round(i.per100g.calories)}`)
  );
  const best = new Map<string, { item: FoodCatalogItem; score: number }>();
  queries.forEach((q) => {
    const ranked = rankAndDedupeMatches(
      pool,
      normalizeFoodSearchQuery(q),
      '',
      40,
      true,
      undefined,
      q,
      opts.semanticEnabled
    );
    for (const { item, score } of ranked) {
      if (exactIds.has(item.id) || barcodesEqual(item.barcode, opts.code)) continue;
      if (exactKeys.has(`${normalizeFoodKey(item.name)}:${Math.round(item.per100g.calories)}`)) continue;
      if (!areDietaryAttributesCompatible(seeds[0].name, item.name, item.category || '')) continue;
      const prev = best.get(item.id);
      if (!prev || score > prev.score) best.set(item.id, { item, score });
    }
  });

  const items = Array.from(best.values())
    .sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id))
    .slice(0, BARCODE_SIMILAR_LIMIT)
    .map((e) => e.item);
  return { items, usedSemantic: semanticItems.length > 0 };
}

export const GET = withTelemetryHandler('/api/food/search', async (request: NextRequest, ctx) => {
  const startedAt = Date.now();
  // Warmed in parallel with auth: the built-in list reads it synchronously (cached 5 min per instance).
  const verifiedWarm = getVerifiedIndex().catch(() => null);
  const auth = await authenticateActiveSession(request);
  await verifiedWarm;
  const authMs = Date.now() - startedAt;
  if (!auth.ok) {
    if (auth.diagUid) {
      ctx.setActor({ id: auth.diagUid, role: auth.diagRole || 'trainee' });
    }
    ctx.setErrorCode(auth.diagCode, auth.message);
    ctx.setAiUsage({ diag: { authMs, ...(auth.diagDetails || {}) } });
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);

  const { searchParams } = new URL(request.url);
  const rawQuery = sanitizeText(searchParams.get('q') || '', 80);
  const sourceFilter = sanitizeText(searchParams.get('source') || 'all', 30);
  const brandFilter = sanitizeText(searchParams.get('brand') || 'all', 60);
  // The trainee's saved meals beyond a name match (related dishes + meaning), asked by the app in parallel to the catalog
  // search so the catalog results never wait for an AI call. Answer: ids only.
  if (searchParams.get('mode') === 'saved') {
    ctx.setActionName('search_saved_meals');
    const empty = NextResponse.json({ savedMealMatches: [] });
    if (session.role !== 'trainee' || normalizeBarcodeInput(rawQuery)) return empty;
    if (normalizeSemanticQueryText(rawQuery).replace(/\s+/g, '').length < 3) return empty;
    if (!(await getSemanticSearchEnabledFast().catch(() => false))) return empty;
    if (!checkRateLimit(`saved-meal-search:${session.id}`, 30, 60).allowed) return empty;
    const savedMealMatches = await savedMealMatchesForSearch(session.id, rawQuery, getTraineeSavedMealTexts);
    return NextResponse.json({ savedMealMatches });
  }
  const requestedMode = searchParams.get('mode') === 'live' || searchParams.get('forceLive') === '1'
    ? 'live'
    : 'db';
  ctx.setActionName(`search_${requestedMode}`);

  // A barcode lookup in external sources has its own generous in-memory bucket (as the former
  // /api/food/barcode had). The persisted 6/min - 25/hour - 60/day "live search" quota is meant for
  // free-text scraping and silently made repeated scans look like "product not found".
  const earlyBarcode = normalizeBarcodeInput(rawQuery);
  if (earlyBarcode && requestedMode === 'live') {
    const barcodeRl = checkRateLimit(`food-barcode:${session.id}`, 20, 60);
    if (!barcodeRl.allowed) {
      ctx.setErrorCode('RATE_LIMITED', 'חריגה ממגבלת סריקות ברקוד');
      return NextResponse.json(
        { error: 'בוצעו יותר מדי בדיקות ברקוד במקורות חיצוניים בזמן קצר. המתן כדקה ונסה שוב.' },
        { status: 429 }
      );
    }
  } else {
    const rl = await consumeRoleRateLimit(
      session,
      requestedMode === 'live' ? 'food_search_live' : 'food_search_db'
    );
    if (!rl.allowed) {
      const fallback =
        requestedMode === 'live'
          ? 'בוצעו יותר מדי חיפושים חיים ברשת. המתן כדקה ונסה שוב.'
          : 'קצב החיפוש מהיר מדי. המתן רגע ונסה שוב.';
      recordRateLimitTelemetry(ctx, rl, { fallbackMessageHe: fallback });
      const errRes = buildRateLimitBlockedPayload(rl, fallback);
      return NextResponse.json(errRes.body, {
        status: 429,
        headers: errRes.headers,
      });
    }
  }

  const limit = Math.min(60, Math.max(8, Number(searchParams.get('limit')) || 36));
  const barcodeCode = normalizeBarcodeInput(rawQuery);
  if (barcodeCode) {
    // Barcode-as-search: every exact match is a result, then a "similar products" section.
    ctx.setActionName(requestedMode === 'live' ? 'barcode_search_live' : 'barcode_search_db');
    const checksumValid = isValidGtinChecksum(barcodeCode);
    const dbStartedAt = Date.now();
    const exactDb = await findExactBarcodeMatchesDb(session, barcodeCode);
    const dbMs = Date.now() - dbStartedAt;

    let exact = exactDb;
    let liveMs = 0;
    let liveCount = 0;
    let liveDiag: unknown = null;
    let lookalikes: FoodCatalogItem[] = [];
    if (requestedMode === 'live') {
      const liveStartedAt = Date.now();
      const live = await lookupLiveBarcodeMatches(barcodeCode);
      liveMs = Date.now() - liveStartedAt;
      liveCount = live.items.length;
      liveDiag = live.diag ?? (live.cachedMiss ? { cachedMiss: true } : null);
      lookalikes = live.lookalikes;
      persistLiveBarcodeMatches(live.items);
      exact = stripInlineImages(mergeExactMatches(barcodeCode, exactDb, live.items));
    }

    // Section 2: AI-resolved products that nobody has confirmed yet (confirmed ones are already in `exact`).
    const aiKey = aiKeyForBarcode(barcodeCode);
    const aiItems = (aiKey ? await listAiRows(aiKey) : [])
      .filter((r) => !r.trusted)
      .map(aiRowToCatalogItem)
      .sort((a, b) => Number(b.aiOrigin === 'sourced') - Number(a.aiOrigin === 'sourced') || a.id.localeCompare(b.id));
    const hasCompleteExact = exact.some((i) => !i.incomplete && isValidMacroSet(i.per100g));
    // The client asks /api/food/barcode-ai only when this says 'needed'.
    let aiStatus: 'not_needed' | 'cached' | 'no_data' | 'error' | 'disabled' | 'needed';
    if (hasCompleteExact || !isGtinLength(barcodeCode)) {
      aiStatus = 'not_needed';
    } else if (aiItems.length > 0) {
      aiStatus = 'cached';
    } else if (isBarcodeAiDisabled()) {
      aiStatus = 'disabled';
    } else {
      const prevAi = aiKey ? await getAiLookup(aiKey) : null;
      aiStatus = isAiLookupFresh(prevAi) ? (prevAi!.status === 'no_data' ? 'no_data' : 'error') : 'needed';
    }

    // A barcode we know by name only (scrapers / OFF dump / earlier lookups kept it without values).
    const identity =
      !hasCompleteExact && isGtinLength(barcodeCode) ? await getBarcodeIdentity(barcodeCode) : null;
    const identitySeeds = identity ? [identitySeedItem(identity)] : [];

    const barcodeSemanticEnabled = await getSemanticSearchEnabledFast().catch(() => false);
    const similarStartedAt = Date.now();
    // Known product -> similar by name (lexical + semantic). Unknown barcode -> the product does not
    // exist in the system, so show same-manufacturer neighbours and retailer look-alikes instead.
    // A half-typed barcode (not a product-code length) only gets its exact matches: computing similar
    // products for every prefix the user types would be wasted work and response size.
    const similar = !isGtinLength(barcodeCode)
      ? { items: [] as FoodCatalogItem[], usedSemantic: false }
      : exact.length > 0
        ? await buildSimilarForBarcode({
            exact,
            code: barcodeCode,
            session,
            semanticEnabled: barcodeSemanticEnabled,
            extraSeeds: identitySeeds,
          })
        : await (async () => {
            const neighbors = await lookupBarcodeNeighborsUnified(barcodeCode);
            // The retailer look-alikes are real products with real names: use the first two as seeds
            // for the same name-based (lexical + semantic) similarity used for found products.
            const byName =
              lookalikes.length > 0 || aiItems.length > 0 || identitySeeds.length > 0
                ? await buildSimilarForBarcode({
                    exact: [...aiItems, ...lookalikes].slice(0, 2),
                    code: barcodeCode,
                    session,
                    semanticEnabled: barcodeSemanticEnabled,
                    extraSeeds: identitySeeds,
                  })
                : { items: [] as FoodCatalogItem[], usedSemantic: false };
            return {
              items: mergeNoExactSimilarTiers(
                barcodeCode,
                [...lookalikes, ...neighbors],
                byName.items,
                BARCODE_SIMILAR_LIMIT
              ),
              usedSemantic: byName.usedSemantic,
            };
          })();
    const similarMs = Date.now() - similarStartedAt;
    // Auto live lookup only for complete product-code lengths; a half-typed barcode must not
    // fan out to Open Food Facts and the retailers on every keystroke.
    const needsLiveFallback =
      requestedMode === 'db' && exact.length === 0 && isGtinLength(barcodeCode);

    ctx.setAiUsage({
      diag: {
        authMs,
        mode: requestedMode,
        kind: 'barcode',
        dbMs,
        liveMs,
        similarMs,
        exactCount: exact.length,
        similarCount: similar.items.length,
        liveCount,
        checksumValid,
        needsLiveFallback,
        ...(liveDiag ? { live: liveDiag as Record<string, unknown> } : {}),
      },
    });

    // The sectioned client sends `sections=1` and reads `barcodeSearch` only: repeating every product in the
    // flat `items` list would double the response (Fast Origin Transfer). Older clients get the flat list.
    const compactBarcodeAnswer = searchParams.get('sections') === '1';
    const similarItems = stripInlineImages(similar.items);
    return NextResponse.json({
      items: compactBarcodeAnswer ? [] : [...exact, ...similarItems],
      availableBrands: [],
      mode: requestedMode,
      fastPath: requestedMode === 'db',
      needsLiveFallback,
      localCount: exact.length,
      sqlCount: exactDb.length,
      liveCount,
      usedHybridRpc: false,
      usedSemanticRrf: similar.usedSemantic,
      semanticSearchEnabled: barcodeSemanticEnabled,
      dbLatencyMs: Date.now() - startedAt,
      mohCount: 0,
      scraperCount: exact.filter((i) => Boolean(i.sourceSiteId)).length,
      barcodeSearch: {
        code: barcodeCode,
        checksumValid,
        exact,
        ai: stripInlineImages(aiItems),
        aiStatus,
        similar: similarItems,
        similarKind: exact.length > 0 || identity ? 'name' : 'manufacturer',
        ...(identity ? { identity: identityForClient(identity) } : {}),
        liveDone: requestedMode === 'live',
      },
    });
  }

  const qNorm = normalizeFoodSearchQuery(rawQuery);
  const digitsQ = rawQuery.replace(/[^0-9]/g, '');
  const isBarcodeQuery = digitsQ.length >= 6 && digitsQ.length === rawQuery.trim().length;

  const sourceMode: 'all' | 'retail' | 'moh_gov' | 'openfoodfacts' =
    sourceFilter === 'retail'
      ? 'retail'
      : sourceFilter === 'moh_gov'
      ? 'moh_gov'
      : sourceFilter === 'openfoodfacts'
      ? 'openfoodfacts'
      : 'all';

  const specificSiteFilter =
    sourceFilter &&
    !['all', 'local', 'retail', 'moh_gov', 'openfoodfacts', 'favorites_recent'].includes(sourceFilter)
      ? sourceFilter
      : undefined;

  const localPool = filterLocalCatalog(sourceFilter);
  const semanticSearchEnabled = await getSemanticSearchEnabledFast().catch(() => false);

  // מצב דפדוף ריק: מחזיר מקומי + שורה קלה מה-SQL בלי לטעון BLOB או סקרייפרים
  if (!qNorm && !isBarcodeQuery) {
    const sqlBrowseStart = Date.now();
    const sqlBrowse =
      sourceFilter === 'local'
        ? { items: [] as FoodCatalogItem[], sqlCount: 0, usedHybridRpc: false }
        : await searchSqlAndCachedCatalog({
            query: '',
            sourceMode,
            sourceFilter: specificSiteFilter,
            brand: brandFilter !== 'all' ? brandFilter : undefined,
            limit,
          });
    const sqlMs = Date.now() - sqlBrowseStart;

    const combinedRaw = [...localPool, ...sqlBrowse.items];
    const availableBrands = collectTopBrandsFromItems(combinedRaw);
    const combined = rankAndDedupeMatches(
      combinedRaw,
      '',
      '',
      limit,
      !specificSiteFilter,
      brandFilter,
      rawQuery,
      semanticSearchEnabled
    ).map((x) => x.item);

    ctx.setAiUsage({
      diag: {
        authMs,
        sqlMs,
        mode: 'browse',
        sourceFilter,
        resultCount: combined.length,
        usedHybridRpc: Boolean(sqlBrowse.usedHybridRpc),
      },
    });

    return NextResponse.json({
      items: combined,
      availableBrands,
      mode: 'db',
      fastPath: true,
      needsLiveFallback: false,
      localCount: localPool.length,
      sqlCount: sqlBrowse.sqlCount,
      ...(('dbError' in sqlBrowse && sqlBrowse.dbError) ? { dbDegraded: true } : {}),
      liveCount: 0,
      usedHybridRpc: Boolean(sqlBrowse.usedHybridRpc),
      usedSemanticRrf: false,
      semanticSearchEnabled,
      dbLatencyMs: Date.now() - startedAt,
    });
  }

  const canUseVectorSemantic =
    semanticSearchEnabled &&
    !isBarcodeQuery &&
    sourceFilter !== 'local' &&
    sourceFilter !== 'favorites_recent' &&
    qNorm.replace(/\s+/g, '').length >= 3;

  // מריץ חיפוש לקסיקלי מהיר ובמקביל בודק קאש וקטורי ב-DB (אם מצב סמנטי מופעל)
  const sqlStartMs = Date.now();
  const [sqlResInitial, cachedQueryVecText] = await Promise.all([
    searchSqlAndCachedCatalog({
      query: rawQuery.trim(),
      sourceMode,
      sourceFilter: specificSiteFilter,
      brand: brandFilter !== 'all' ? brandFilter : undefined,
      limit,
    }),
    canUseVectorSemantic
      ? getCachedQueryEmbeddingTextSql(rawQuery.trim())
      : Promise.resolve(null),
  ]);
  const sqlMs = Date.now() - sqlStartMs;

  let sqlRes = sqlResInitial;
  let fastPool = [...localPool, ...sqlRes.items];
  let fastRanked = rankAndDedupeMatches(
    fastPool,
    qNorm,
    digitsQ,
    limit,
    !specificSiteFilter,
    brandFilter,
    rawQuery,
    semanticSearchEnabled
  );

  const initialStrongHits = fastRanked.filter((x) => x.score >= 60).length;
  let usedSemanticRrf = false;
  let embedMs = 0;

  // אסקלציה סמנטית מבוקרת: מופעלת רק כשמצב סמנטי דלוק וגם יש קאש וקטורי מוכן או מחסור בהתאמות חזקות
  if (
    canUseVectorSemantic &&
    (cachedQueryVecText ||
      shouldEscalateToSemanticSearch({
        query: rawQuery.trim(),
        lexicalStrongHits: initialStrongHits,
        lexicalTotalHits: fastRanked.length,
        isBarcode: isBarcodeQuery,
      }))
  ) {
    const embedStartMs = Date.now();
    let queryVecText = cachedQueryVecText;
    if (!queryVecText) {
      const embedRl = await consumeRoleRateLimit(session, 'food_search_embed');
      if (!embedRl.allowed) {
        recordRateLimitTelemetry(ctx, embedRl, { degraded: true });
      }
      queryVecText = (
        await getOrCreateQueryEmbeddingText(rawQuery.trim(), {
          allowGeminiCall: embedRl.allowed,
        })
      ).vectorText;
    }

    if (queryVecText) {
      const semanticRes = await searchSqlAndCachedCatalog({
        query: rawQuery.trim(),
        sourceMode,
        sourceFilter: specificSiteFilter,
        brand: brandFilter !== 'all' ? brandFilter : undefined,
        queryEmbeddingText: queryVecText,
        semanticWeight: 1.0,
        limit,
      });

      if (semanticRes.usedSemanticRrf && semanticRes.items.length > 0) {
        usedSemanticRrf = true;
        sqlRes = {
          items: [...semanticRes.items, ...sqlResInitial.items],
          sqlCount: Math.max(semanticRes.sqlCount, sqlResInitial.sqlCount),
          usedHybridRpc: true,
          usedSemanticRrf: true,
        };
        fastPool = [...localPool, ...sqlRes.items];
        fastRanked = rankAndDedupeMatches(
          fastPool,
          qNorm,
          digitsQ,
          limit,
          !specificSiteFilter,
          brandFilter,
          rawQuery,
          true
        );
      }
    }
    embedMs = Date.now() - embedStartMs;
  }

  const availableBrands = collectTopBrandsFromItems(
    brandFilter !== 'all' ? fastRanked.map((e) => e.item) : fastPool
  );

  const retailSitesSeen = new Set<string>();
  let strongHits = 0;
  for (const { item, score } of fastRanked) {
    if (score >= 60) strongHits += 1;
    if (item.sourceSiteId && item.sourceSiteId !== 'moh_gov' && item.source !== 'moh') {
      retailSitesSeen.add(item.sourceSiteId);
    }
  }

  const supportsLiveSite =
    qNorm.replace(/\s+/g, '').length >= 3 &&
    !isBarcodeQuery &&
    sourceFilter !== 'local' &&
    sourceFilter !== 'shufersal' &&
    sourceFilter !== 'openfoodfacts' &&
    sourceFilter !== 'moh_gov' &&
    sourceFilter !== 'tara' &&
    sourceFilter !== 'berman' &&
    sourceFilter !== 'favorites_recent';

  const hasEnoughFromDb = specificSiteFilter
    ? fastRanked.length >= 6
    : retailSitesSeen.size >= 2 && strongHits >= 4;

  const needsLiveFallback = supportsLiveSite && !hasEnoughFromDb;

  // Phase 1 (DB Fast-Path תמידי): לעולם לא חוסם את ה-UI בהמתנה לאתרים חיצוניים
  if (requestedMode === 'db') {
    const items = fastRanked.map((e) => e.item);
    ctx.setAiUsage({
      diag: {
        authMs,
        sqlMs,
        embedMs,
        mode: 'db',
        queryLen: qNorm.length,
        sourceFilter,
        resultCount: items.length,
        usedHybridRpc: Boolean(sqlRes.usedHybridRpc),
        usedSemanticRrf,
        needsLiveFallback,
      },
    });
    return NextResponse.json({
      items,
      availableBrands,
      mode: 'db',
      fastPath: true,
      needsLiveFallback,
      localCount: fastRanked.length,
      sqlCount: sqlRes.sqlCount,
      ...(sqlRes.dbError ? { dbDegraded: true } : {}),
      liveCount: 0,
      usedHybridRpc: Boolean(sqlRes.usedHybridRpc),
      usedSemanticRrf,
      semanticSearchEnabled,
      dbLatencyMs: Date.now() - startedAt,
      mohCount: items.filter((i) => i.source === 'moh' || i.sourceSiteId === 'moh_gov').length,
      scraperCount: items.filter((i) => Boolean(i.sourceSiteId)).length,
    });
  }

  // Phase 2 (mode=live): חיפוש משלים באתרים חיים עם Query Cache + Circuit Breaker (+ שכתוב סמנטי כשמופעל)
  let liveMatches: FoodCatalogItem[] = [];
  let liveMs = 0;
  if (supportsLiveSite || (requestedMode === 'live' && qNorm.length >= 2 && !isBarcodeQuery)) {
    const liveStartMs = Date.now();
    liveMatches = await searchLiveScrapers(
      rawQuery.trim(),
      specificSiteFilter ? (specificSiteFilter as ScraperSourceId) : undefined,
      undefined,
      { semanticMode: semanticSearchEnabled }
    );
    liveMs = Date.now() - liveStartMs;
  }

  if (liveMatches.length > 0) {
    try {
      const persistAndEmbedTask = persistCatalogItemsToDb(liveMatches)
        .then((savedRes) => {
          if (semanticSearchEnabled && savedRes.savedCount > 0) {
            return backfillFoodCatalogEmbeddingsBatch(
              Math.min(40, savedRes.savedCount)
            );
          }
          return undefined;
        })
        .catch(() => undefined);
      waitUntil(persistAndEmbedTask);
    } catch {
      // ignore outside Vercel lifecycle
    }
  }

  const livePool = [...localPool, ...sqlRes.items, ...liveMatches];
  const finalRanked = rankAndDedupeMatches(
    livePool,
    qNorm,
    digitsQ,
    limit,
    !specificSiteFilter,
    brandFilter,
    rawQuery,
    semanticSearchEnabled
  );
  const deduped = finalRanked.map((e) => e.item);
  const finalBrands = collectTopBrandsFromItems(
    brandFilter !== 'all' ? deduped : livePool
  );

  ctx.setAiUsage({
    diag: {
      authMs,
      sqlMs,
      embedMs,
      liveMs,
      mode: 'live',
      queryLen: qNorm.length,
      sourceFilter,
      resultCount: deduped.length,
      liveMatches: liveMatches.length,
      usedHybridRpc: Boolean(sqlRes.usedHybridRpc),
      usedSemanticRrf,
    },
  });

  return NextResponse.json({
    items: deduped,
    availableBrands: finalBrands,
    mode: 'live',
    fastPath: false,
    needsLiveFallback: false,
    localCount: fastRanked.length,
    sqlCount: sqlRes.sqlCount,
    ...(sqlRes.dbError ? { dbDegraded: true } : {}),
    liveCount: liveMatches.length,
    usedHybridRpc: Boolean(sqlRes.usedHybridRpc),
    usedSemanticRrf,
    semanticSearchEnabled,
    dbLatencyMs: Date.now() - startedAt,
    mohCount: deduped.filter((i) => i.source === 'moh' || i.sourceSiteId === 'moh_gov').length,
    scraperCount: deduped.filter((i) => Boolean(i.sourceSiteId)).length,
  });
});
