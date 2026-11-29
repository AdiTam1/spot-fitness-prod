import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  computeFoodCatalogContentHash,
  computeSourceImageHashClient,
  extractImageUrlFromHtml,
  normalizeHttpImageUrl,
  parseXmlSitemapEntries,
  planCheckpointSyncTargets,
  shouldSkipProductDetailFetch,
} from '../scrapers/catalogHash';
import {
  assertSafePublicHttpsUrl,
  buildVersionedCatalogImageKey,
  detectCatalogImageMagicMime,
  isPrivateOrReservedIp,
} from '../catalogImageSync';
import {
  createR2PresignedGetUrl,
  createR2PresignedPutUrl,
  extractCatalogKeyFromPublicUrl,
  getR2Config,
  sanitizeAndEncodeR2Key,
} from '../r2Storage';
import type { TraineeProfile } from '../../types/nutrition';
import {
  collectTraineeInlineBase64Urls,
  hasTraineeInlineBase64,
  replaceInlineBase64InTrainee,
} from '../mediaOffload';
import { MAX_MEAL_MEDIA_BYTES, detectSafeImageMimeFromBuffer } from '../mediaServer';
import {
  addIgnoredTitleRuleToDiagnostics,
  buildIgnoredTitleSet,
  createEmptyScraperDiagnosticsState,
  filterItemsAgainstIgnoredTitles,
  isProductTitleIgnored,
  mergeSkippedSamplesIntoDiagnostics,
  normalizeIgnoredProductTitle,
  removeIgnoredTitleRuleFromDiagnostics,
} from '../scrapers/titleFilter';
import {
  SkippedSampleCollector,
  classifyRejectedMacrosReason,
} from '../scrapers/skippedSampleBuilder';

describe('Catalog Hash, Layer-1 Pre-Scrape Guard & Sitemap Parser', () => {
  it('computeFoodCatalogContentHash is deterministic across unit order & float precision', () => {
    const hashA = computeFoodCatalogContentHash({
      name: '  גבינה לבנה   5% ',
      brand: 'תנובה',
      category: 'מוצרי חלב',
      barcode: '7290000123456',
      per100g: { calories: 95, protein: 9.0, carbs: 4.14, fat: 5.0 },
      units: [
        { label: 'גביע', grams: 250 },
        { label: '100 גרם', grams: 100 },
      ],
      sourceUrl: 'https://example.co.il/p/1',
    });

    const hashB = computeFoodCatalogContentHash({
      name: 'גבינה לבנה 5%',
      brand: 'תנובה',
      category: 'מוצרי חלב',
      barcode: '7290000123456',
      per100g: { calories: 95.04, protein: 9, carbs: 4.1, fat: 5 },
      units: [
        { label: '100 גרם', grams: 100 },
        { label: 'גביע', grams: 250 },
      ],
      sourceUrl: 'https://example.co.il/p/1',
    });

    assert.equal(hashA, hashB);
    assert.equal(hashA.length, 32);

    const hashChanged = computeFoodCatalogContentHash({
      name: 'גבינה לבנה 5%',
      brand: 'תנובה',
      category: 'מוצרי חלב',
      barcode: '7290000123456',
      per100g: { calories: 96, protein: 9, carbs: 4.1, fat: 5 },
      units: [{ label: 'גביע', grams: 250 }],
      sourceUrl: 'https://example.co.il/p/1',
    });
    assert.notEqual(hashA, hashChanged);
  });

  it('extractImageUrlFromHtml & normalizeHttpImageUrl block SVG/placeholders and upgrade protocol', () => {
    const html = `
      <html>
        <head>
          <meta property="og:image" content="//cdn.example.co.il/images/product-123.jpg" />
        </head>
      </html>
    `;
    const url = extractImageUrlFromHtml(html, 'https://example.co.il/item/1');
    assert.equal(url, 'https://cdn.example.co.il/images/product-123.jpg');

    assert.equal(normalizeHttpImageUrl('https://example.co.il/icon.svg'), undefined);
    assert.equal(normalizeHttpImageUrl('https://example.co.il/placeholder.png'), undefined);
    assert.equal(normalizeHttpImageUrl('data:image/png;base64,AAAA'), undefined);
  });

  it('parseXmlSitemapEntries extracts URL + lastmod pairs cleanly', () => {
    const xml = `
      <urlset>
        <url><loc>https://berman.co.il/product/bread-1/</loc><lastmod>2026-10-01T12:00:00Z</lastmod></url>
        <url><loc>https://berman.co.il/product/bread-2/</loc><lastmod>2026-10-02</lastmod></url>
      </urlset>
    `;
    const entries = parseXmlSitemapEntries(xml);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].lastmod, '2026-10-01T12:00:00Z');
    assert.equal(entries[1].url, 'https://berman.co.il/product/bread-2/');
  });

  it('shouldSkipProductDetailFetch enforces Layer-1 lastmod, completeness & freshness rules', () => {
    const now = 1_795_000_000_000;
    const syncedRow = {
      id: 'tara-1',
      dataCompleteness: 1 | 2 | 16,
      imageStatus: 'synced',
      sourceLastmod: '2026-11-01',
      updatedAtMs: now - 5 * 86_400_000,
      sourceSiteId: 'tara',
    };
    assert.equal(shouldSkipProductDetailFetch(syncedRow, { candidateLastmod: '2026-11-01', nowMs: now }), true);
    assert.equal(shouldSkipProductDetailFetch(syncedRow, { candidateLastmod: '2026-11-20', nowMs: now }), true);
    assert.equal(shouldSkipProductDetailFetch(syncedRow, { force: true, nowMs: now }), false);

    // Must NOT skip if stale (>30d) and lastmod differs
    const staleRow = { ...syncedRow, updatedAtMs: now - 45 * 86_400_000 };
    assert.equal(shouldSkipProductDetailFetch(staleRow, { candidateLastmod: '2026-11-28', nowMs: now }), false);

    // Must NOT skip if image is pending
    const pendingImgRow = { ...syncedRow, imageStatus: 'pending', dataCompleteness: 1 };
    assert.equal(shouldSkipProductDetailFetch(pendingImgRow, { nowMs: now }), false);

    // Text-only source (moh_gov) skips cleanly when fresh with macros
    const mohRow = {
      id: 'moh_gov-101',
      dataCompleteness: 1,
      imageStatus: 'none',
      updatedAtMs: now - 2 * 86_400_000,
      sourceSiteId: 'moh_gov',
    };
    assert.equal(shouldSkipProductDetailFetch(mohRow, { nowMs: now }), true);
  });
});

describe('R2 Storage Security, SSRF Protection, Magic Bytes & Cache Busting', () => {
  it('blocks private IPv4, cloud metadata, loopback & IPv4-mapped IPv6 addresses', async () => {
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('10.20.30.40'), true);
    assert.equal(isPrivateOrReservedIp('172.16.0.5'), true);
    assert.equal(isPrivateOrReservedIp('192.168.1.1'), true);
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('::1'), true);
    assert.equal(isPrivateOrReservedIp('fe80::1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
    assert.equal(isPrivateOrReservedIp('104.21.10.20'), false);

    await assert.rejects(() => assertSafePublicHttpsUrl('http://images.openfoodfacts.org/a.jpg', true));
    await assert.rejects(() => assertSafePublicHttpsUrl('https://127.0.0.1/img.png', true));
    await assert.rejects(() => assertSafePublicHttpsUrl('https://user:pass@cdn.example.com/a.jpg', true));
  });

  it('generates versioned R2 catalog keys for safe immutable CDN cache-busting', () => {
    const h1 = computeSourceImageHashClient('https://cdn.example.com/v1/product.jpg')!;
    const h2 = computeSourceImageHashClient('https://cdn.example.com/v2/product.jpg')!;
    const k1 = buildVersionedCatalogImageKey({
      catalogId: 'tara-cottage',
      sourceSiteId: 'tara',
      barcode: '7290001112223',
      sourceImageHash: h1,
    });
    const k2 = buildVersionedCatalogImageKey({
      catalogId: 'tara-cottage',
      sourceSiteId: 'tara',
      barcode: '7290001112223',
      sourceImageHash: h2,
    });
    assert.notEqual(k1, k2);
    assert.ok(k1.startsWith('catalog/tara/'));
    assert.ok(k1.endsWith('.webp'));
    assert.equal(
      extractCatalogKeyFromPublicUrl(`https://fitness-media.spot-base.com/${k1}`),
      k1
    );
  });

  it('rejects SVG/HTML/XML XSS payloads in both catalog & private media Magic Bytes detectors', async () => {
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.equal(detectCatalogImageMagicMime(svgBuf), null);
    assert.equal(detectSafeImageMimeFromBuffer(svgBuf), null);

    const htmlBuf = Buffer.from('   <!DOCTYPE html><html><body>Just a moment...</body></html>');
    assert.equal(detectCatalogImageMagicMime(htmlBuf), null);
    assert.equal(detectSafeImageMimeFromBuffer(htmlBuf), null);

    // Real Sharp WebP compression produces valid WebP Magic Bytes
    const rawPng = await sharp({
      create: { width: 40, height: 40, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();
    assert.equal(detectCatalogImageMagicMime(rawPng), 'image/png');
    assert.equal(detectSafeImageMimeFromBuffer(rawPng), 'image/png');

    const webp = await sharp(rawPng).resize(24, 24).webp({ quality: 78 }).toBuffer();
    assert.equal(detectCatalogImageMagicMime(webp), 'image/webp');
    assert.equal(detectSafeImageMimeFromBuffer(webp), 'image/webp');
  });

  it('signs R2 Presigned PUT cleanly with aws4fetch (signQuery + Content-Type, 120s TTL) & enforces 3.5MB cap', async () => {
    assert.equal(MAX_MEAL_MEDIA_BYTES, 3_500_000);
    assert.equal(sanitizeAndEncodeR2Key('../etc/passwd'), null);
    assert.equal(
      sanitizeAndEncodeR2Key('trainees/t1/meal/2026-11-28/img_abc.webp'),
      'trainees/t1/meal/2026-11-28/img_abc.webp'
    );

    const prevEnv = { ...process.env };
    try {
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
      delete process.env.R2_ACCESS_KEY_ID;
      delete process.env.R2_SECRET_ACCESS_KEY;
      assert.equal(getR2Config().privateDriver, 'minio');

      process.env.CLOUDFLARE_ACCOUNT_ID = 'acc1234567890';
      process.env.R2_ACCESS_KEY_ID = 'r2key123';
      process.env.R2_SECRET_ACCESS_KEY = 'r2secret123';
      process.env.R2_PRIVATE_BUCKET = 'spot-private-media';
      delete process.env.MEDIA_PRIVATE_DRIVER;

      const cfg = getR2Config();
      assert.equal(cfg.privateDriver, 'dual');
      assert.equal(cfg.publicCatalogBaseUrl, 'https://fitness-media.spot-base.com');

      const presigned = await createR2PresignedPutUrl({
        bucket: cfg.privateBucket,
        key: 'trainees/u1/meal/2026-11-28/img_test.webp',
        contentType: 'image/webp',
        expiresSeconds: 120,
      });
      assert.equal(presigned.ok, true);
      assert.ok(presigned.url);
      const parsed = new URL(presigned.url!);
      assert.equal(parsed.hostname, 'acc1234567890.r2.cloudflarestorage.com');
      assert.equal(parsed.searchParams.get('X-Amz-Expires'), '120');
      assert.ok(parsed.searchParams.get('X-Amz-Signature'));
      assert.ok((parsed.searchParams.get('X-Amz-SignedHeaders') || '').includes('content-type'));
    } finally {
      process.env = prevEnv;
    }
  });

  it('planCheckpointSyncTargets prevents source starvation, skips recent completions, and prioritizes in_progress', () => {
    const sources = [
      'openfoodfacts',
      'shufersal',
      'victory',
      'rami_levy',
      'nizat',
      'teva_bri',
      'myprotein',
    ] as const;

    const cutoff = '2026-11-28T10:00:00.000Z';
    const plan = planCheckpointSyncTargets(
      sources,
      [
        {
          sourceId: 'openfoodfacts',
          status: 'completed',
          completedFullCycleAt: '2026-11-28T11:30:00.000Z',
          lastRunAt: '2026-11-28T11:30:00.000Z',
          cycleCount: 2,
        },
        {
          sourceId: 'shufersal',
          status: 'error',
          lastRunAt: '2026-11-28T09:00:00.000Z',
          cycleCount: 0,
        },
        {
          sourceId: 'victory',
          status: 'completed',
          // Older than cutoff -> should run again
          completedFullCycleAt: '2026-11-28T08:00:00.000Z',
          lastRunAt: '2026-11-28T08:00:00.000Z',
          cycleCount: 1,
        },
        {
          sourceId: 'rami_levy',
          status: 'in_progress',
          lastRunAt: '2026-11-28T12:00:00.000Z',
          cycleCount: 0,
        },
        {
          sourceId: 'nizat',
          status: 'completed',
          // cycleCount === 0 should NOT count as completed cycle
          completedFullCycleAt: '2026-11-28T12:00:00.000Z',
          lastRunAt: '2026-11-28T07:00:00.000Z',
          cycleCount: 0,
        },
      ],
      {
        cycleCutoffIso: cutoff,
        skipSourceIds: new Set(['shufersal']),
      }
    );

    assert.equal(plan.totalSourcesCount, 7);
    assert.deepEqual(plan.completedSourceIds, ['openfoodfacts']);
    assert.deepEqual(plan.skippedInSessionIds, ['shufersal']);
    // Priority order: in_progress (rami_levy) -> never run / idle (teva_bri, myprotein)
    // -> stale/cycleCount=0 completed sorted by oldest lastRunAt (nizat 07:00, victory 08:00)
    assert.deepEqual(plan.pendingTargets, [
      'rami_levy',
      'teva_bri',
      'myprotein',
      'nizat',
      'victory',
    ]);

    // force: true overrides cycleCutoffIso and includes openfoodfacts back in the queue
    const forcedPlan = planCheckpointSyncTargets(
      sources,
      [
        {
          sourceId: 'openfoodfacts',
          status: 'completed',
          completedFullCycleAt: '2026-11-28T11:30:00.000Z',
          lastRunAt: '2026-11-28T11:30:00.000Z',
          cycleCount: 2,
        },
      ],
      { cycleCutoffIso: cutoff, force: true }
    );
    assert.deepEqual(forcedPlan.completedSourceIds, []);
    assert.ok(forcedPlan.pendingTargets.includes('openfoodfacts'));
  });

  it('scraper diagnostics and ignored-title rules normalize Hebrew titles, purge samples, and block future saves', () => {
    const tA = normalizeIgnoredProductTitle('  גלילי  נייר טואלט   32 יח׳ ');
    const tB = normalizeIgnoredProductTitle("גלילי נייר טואלט 32 יח'");
    assert.equal(tA, tB);

    let state = createEmptyScraperDiagnosticsState();
    state = mergeSkippedSamplesIntoDiagnostics(state, {
      sourceSiteId: 'shufersal',
      reasonCounts: { no_nutrition_block: 2, zero_calories_product: 1 },
      samples: [
        {
          sampleKey: 'shufersal:no_nutrition_block:tp',
          sourceSiteId: 'shufersal',
          sourceSiteName: 'שופרסל אונליין',
          reason: 'no_nutrition_block',
          reasonLabelHe: 'ללא טבלת ערכים תזונתיים בדף',
          title: 'גלילי נייר טואלט 32 יח׳',
          normalizedTitle: tA,
          firstSeenAt: '2026-11-29T10:00:00.000Z',
          lastSeenAt: '2026-11-29T10:00:00.000Z',
          seenCount: 1,
        },
        {
          sampleKey: 'shufersal:zero_calories_product:water',
          sourceSiteId: 'shufersal',
          sourceSiteName: 'שופרסל אונליין',
          reason: 'zero_calories_product',
          reasonLabelHe: 'מוצר 0 קלוריות (מים / תה / משקה דיאט)',
          title: 'מים מינרליים נביעות 1.5 ליטר',
          normalizedTitle: normalizeIgnoredProductTitle('מים מינרליים נביעות 1.5 ליטר'),
          firstSeenAt: '2026-11-29T10:01:00.000Z',
          lastSeenAt: '2026-11-29T10:01:00.000Z',
          seenCount: 1,
        },
      ],
    });
    assert.equal(state.samples.length, 2);

    // Block "גלילי נייר טואלט 32 יח׳" -> immediately purged from active failed samples
    state = addIgnoredTitleRuleToDiagnostics(state, {
      title: 'גלילי נייר טואלט 32 יח׳',
      sourceSiteId: 'shufersal',
    });
    assert.equal(state.ignoredTitles.length, 1);
    assert.equal(state.samples.length, 1);
    assert.equal(state.samples[0].sampleKey, 'shufersal:zero_calories_product:water');

    const ignoredSet = buildIgnoredTitleSet(state.ignoredTitles);
    assert.equal(isProductTitleIgnored("גלילי נייר טואלט 32 יח'", ignoredSet), true);
    assert.equal(
      isProductTitleIgnored("גלילי נייר טואלט 32 יח' — מולט", ignoredSet, 'מולט'),
      true
    );

    // Re-reporting the blocked item increments ignoredSkippedCount without re-adding to samples
    state = mergeSkippedSamplesIntoDiagnostics(state, {
      sourceSiteId: 'shufersal',
      samples: [
        {
          sampleKey: 'shufersal:no_nutrition_block:tp',
          sourceSiteId: 'shufersal',
          sourceSiteName: 'שופרסל אונליין',
          reason: 'no_nutrition_block',
          reasonLabelHe: 'ללא טבלת ערכים תזונתיים בדף',
          title: "גלילי נייר טואלט 32 יח'",
          normalizedTitle: tB,
          firstSeenAt: '2026-11-29T11:00:00.000Z',
          lastSeenAt: '2026-11-29T11:00:00.000Z',
          seenCount: 1,
        },
      ],
    });
    assert.equal(state.samples.length, 1);
    assert.equal(state.ignoredSkippedCount, 1);

    // Pre-DB filter strips blocked product titles even if valid macros were somehow attached
    const filtered = filterItemsAgainstIgnoredTitles(
      [
        { name: "גלילי נייר טואלט 32 יח' — מולט", brand: 'מולט' },
        { name: 'גבינת קוטג 5%', brand: 'תנובה' },
      ],
      ignoredSet
    );
    assert.equal(filtered.skippedCount, 1);
    assert.equal(filtered.allowed.length, 1);
    assert.equal(filtered.allowed[0].name, 'גבינת קוטג 5%');

    // Unblocking removes rule cleanly
    state = removeIgnoredTitleRuleFromDiagnostics(state, tA);
    assert.equal(state.ignoredTitles.length, 0);
  });

  it('SkippedSampleCollector classifies HTML/macro failures and respects ignored titles', () => {
    assert.equal(classifyRejectedMacrosReason({ calories: 120, protein: null, carbs: 10, fat: 3 }), 'missing_macro_labels');
    assert.equal(classifyRejectedMacrosReason({ calories: 0, protein: 0, carbs: 0, fat: 0 }), 'zero_calories_product');
    assert.equal(classifyRejectedMacrosReason({ calories: 200, protein: 140, carbs: 10, fat: 5 }), 'invalid_macro_values');

    const ignored = buildIgnoredTitleSet([
      {
        title: "גלילי נייר טואלט 32 יח'",
        normalizedTitle: normalizeIgnoredProductTitle("גלילי נייר טואלט 32 יח'"),
        addedAt: '2026-11-29T10:00:00.000Z',
      },
    ]);
    const collector = new SkippedSampleCollector(ignored);

    assert.equal(collector.isIgnored("גלילי נייר טואלט 32 יח' — מולט", 'מולט'), true);
    const savedIgnored = collector.recordFromHtmlFailure('victory', 'ויקטורי', {
      url: 'https://www.victoryonline.co.il/product/tp-1',
      httpStatus: 200,
      titleHint: "גלילי נייר טואלט 32 יח'",
      brandHint: 'מולט',
      html: '<html><body><h1>גלילי נייר טואלט 32 יח\'</h1></body></html>',
    });
    assert.equal(savedIgnored, false);

    const savedNoNutrition = collector.recordFromHtmlFailure('nizat', 'ניצת הדובדבן', {
      url: 'https://www.nizat.com/productinfo.aspx?prodid=555',
      httpStatus: 200,
      productCode: '555',
      searchTerm: 'קפה',
      html: `
        <html><head><meta property="og:image" content="/images/products/coffee.jpg" /></head><body>
          <nav class="breadcrumb">בית / משקאות</nav>
          <h1>קפסולות קפה 500 גרם</h1>
          <p>ברקוד: 7290001122334</p>
        </body></html>
      `,
    });
    assert.equal(savedNoNutrition, true);

    const savedZeroMacros = collector.recordFromHtmlFailure('berman', 'ברמן', {
      url: 'https://berman.co.il/product/water-drop/',
      httpStatus: 200,
      html: `
        <html><body>
          <h1>תמצית אפס</h1>
          <table>
            <tr><th>אנרגיה</th><td>0</td></tr>
            <tr><th>חלבונים</th><td>0</td></tr>
            <tr><th>סך הפחמימות</th><td>0</td></tr>
            <tr><th>סך השומנים</th><td>0</td></tr>
          </table>
        </body></html>
      `,
    });
    assert.equal(savedZeroMacros, true);

    const savedHttpErr = collector.recordFromHtmlFailure('tara', 'מחלבות טרה', {
      url: 'https://www.tara.co.il/broken-product.html',
      httpStatus: 503,
      blocked: false,
      html: '',
    });
    assert.equal(savedHttpErr, true);

    const diagFields = collector.toPageDiagFields();
    assert.equal(diagFields.ignoredSkippedCount, 1);
    assert.equal(diagFields.skippedSamples?.length, 3);
    assert.deepEqual(diagFields.skipReasonCounts, {
      no_nutrition_block: 1,
      zero_calories_product: 1,
      http_error: 1,
    });

    const noNutSample = diagFields.skippedSamples!.find((s) => s.reason === 'no_nutrition_block')!;
    assert.equal(noNutSample.title, 'קפסולות קפה 500 גרם');
    assert.equal(noNutSample.barcode, '7290001122334');
    assert.equal(noNutSample.packageText, '500 גרם');
    assert.equal(noNutSample.sourceImageUrl, 'https://www.nizat.com/images/products/coffee.jpg');
    assert.equal(noNutSample.searchTerm, 'קפה');

    const zeroSample = diagFields.skippedSamples!.find((s) => s.reason === 'zero_calories_product')!;
    assert.equal(zeroSample.rawNutritionRows?.length, 4);
    assert.deepEqual(zeroSample.extractedMacros, { calories: 0, protein: 0, carbs: 0, fat: 0 });
  });

  it('signs R2 Presigned GET cleanly for direct browser image redirects', async () => {
    const prevEnv = { ...process.env };
    try {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acc1234567890';
      process.env.R2_ACCESS_KEY_ID = 'ak_test_123';
      process.env.R2_SECRET_ACCESS_KEY = 'sk_test_secret_456';
      process.env.R2_PRIVATE_BUCKET = 'fitness-private-media';

      const presignedGet = await createR2PresignedGetUrl({
        bucket: 'fitness-private-media',
        key: 'trainees/tr-1/meal/sample.webp',
        expiresSeconds: 900,
      });
      assert.equal(presignedGet.ok, true);
      assert.ok(presignedGet.url);
      const parsed = new URL(presignedGet.url!);
      assert.equal(parsed.hostname, 'acc1234567890.r2.cloudflarestorage.com');
      assert.equal(parsed.searchParams.get('X-Amz-Expires'), '900');
      assert.ok(parsed.searchParams.get('X-Amz-Signature'));
      assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'host');
    } finally {
      process.env = prevEnv;
    }
  });

  it('collectTraineeInlineBase64Urls & replaceInlineBase64InTrainee offload inline photos and strip completed job drafts', () => {
    const imgA = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/';
    const imgB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAY=';
    const baseTpl = {
      id: 'tpl-1',
      name: 'בסיס',
      description: '',
      dayType: 'workout' as const,
      tolerancePercent: 10,
      ownerCoachId: 'coach-1',
      meals: [],
    };
    const trainee: TraineeProfile = {
      id: 'tr-test',
      name: 'טסט',
      email: 't@example.com',
      password: '',
      avatar: '🏋️',
      phone: '0500000000',
      tolerancePercent: 10,
      sharedCoachIds: [],
      workoutTemplate: baseTpl,
      restTemplate: { ...baseTpl, id: 'tpl-2', dayType: 'rest' },
      favoriteFoodIds: [],
      status: 'active',
      sessionVersion: 1,
      primaryCoachId: 'coach-1',
      goal: 'חיטוב',
      currentWeight: 70,
      targetWeight: 68,
      weightHistory: [],
      logs: {
        '2026-11-29': {
          date: '2026-11-29',
          dayType: 'workout' as const,
          waterCups: 4,
          waterGoal: 12,
          meals: {
            lunch: {
              mealSlotId: 'lunch',
              items: [],
              photoDataUrl: imgA,
              photoDataUrls: [imgA, '/api/media/view?path=trainees/tr-test/meal/existing.jpg'],
              photoStore: { h1: imgA, h2: imgB },
              updatedAt: '2026-11-29T12:00:00.000Z',
            },
          },
        },
      },
      savedMeals: [
        {
          id: 'sm-1',
          title: 'ארוחת בוקר',
          items: [],
          totalCalories: 400,
          totalProtein: 30,
          totalCarbs: 40,
          totalFat: 10,
          photoDataUrl: imgB,
          isFavorite: false,
          isPinned: false,
          useCount: 1,
          createdAt: '2026-11-29T10:00:00.000Z',
          updatedAt: '2026-11-29T10:00:00.000Z',
        },
      ],
      pendingAiJobs: [
        {
          id: 'job-1',
          targetTraineeId: 'tr-test',
          date: '2026-11-29',
          mealSlotId: 'lunch',
          mealSlotName: 'צהריים',
          mode: 'photo' as const,
          photoDataUrls: [imgA],
          status: 'completed' as const,
          startedAt: '2026-11-29T11:00:00.000Z',
          retryPayload: {
            traineeId: 'tr-test',
            date: '2026-11-29',
            mealSlotId: 'lunch',
            mode: 'photo' as const,
            photos: [{ dataUrl: imgA, angle: 'unset' as const }],
            failedAt: '2026-11-29T11:00:00.000Z',
          },
        },
      ],
    };

    assert.equal(hasTraineeInlineBase64(trainee), true);
    const collected = collectTraineeInlineBase64Urls(trainee);
    assert.deepEqual(collected, [imgA, imgB]);

    const replacedMap = new Map<string, string>([
      [imgA, '/api/media/view?path=trainees/tr-test/meal/aaa1112223334445.jpg'],
      [imgB, '/api/media/view?path=trainees/tr-test/meal/bbb1112223334445.png'],
    ]);
    const res = replaceInlineBase64InTrainee(trainee, replacedMap);
    assert.ok(res.replacedCount >= 5);
    assert.equal(res.cleanedCompletedJobRetry, true);
    assert.equal(hasTraineeInlineBase64(res.trainee), false);
    assert.equal(
      res.trainee.logs['2026-11-29'].meals.lunch.photoDataUrl,
      '/api/media/view?path=trainees/tr-test/meal/aaa1112223334445.jpg'
    );
    assert.equal(
      res.trainee.logs['2026-11-29'].meals.lunch.photoStore?.h2,
      '/api/media/view?path=trainees/tr-test/meal/bbb1112223334445.png'
    );
    assert.equal(
      res.trainee.savedMeals?.[0].photoDataUrl,
      '/api/media/view?path=trainees/tr-test/meal/bbb1112223334445.png'
    );
    assert.equal(res.trainee.pendingAiJobs?.[0].retryPayload, undefined);
  });
});
