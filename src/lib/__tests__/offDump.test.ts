import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  buildOffFrontImageUrl,
  importOffDumpLines,
  classifyOffDumpRejection,
  mapOffDumpRecord,
  offImageFolder,
  OffDumpRecord,
  OFF_REJECT_TO_SKIP_REASON,
  parseIsraeliOffLine,
  recordOffDumpRejection,
} from '../scrapers/offDump';
import { SkippedSampleCollector } from '../scrapers/skippedSampleBuilder';
import { buildIgnoredTitleSet } from '../scrapers/titleFilter';
import { runOffDumpImport } from '../../workers/offDumpEntry';

// Modeled on a real record from openfoodfacts-products.jsonl.gz (Israeli-listed US product).
const LAYS: OffDumpRecord = {
  code: '0815871010009',
  lang: 'en',
  product_name: 'Potato chips',
  product_name_en: 'Potato chips',
  brands: "Lay's",
  stores: '',
  quantity: '',
  serving_quantity: 28.35,
  countries_tags: ['en:israel', 'en:united-states'],
  last_modified_t: 1752468866,
  nutriments: {
    'energy-kcal_100g': 564,
    proteins_100g: 7.05,
    carbohydrates_100g: 52.91,
    fat_100g: 35.27,
  },
  images: {
    selected: {
      front: { en: { rev: '8', sizes: { '100': {}, '200': {}, '400': {}, full: {} } } },
    },
  },
};
const line = (r: unknown) => JSON.stringify(r);

describe('OFF dump mapping', () => {
  it('maps a real-shaped record: id, macros, serving unit, brand, lastmod', () => {
    const item = mapOffDumpRecord(LAYS)!;
    assert.ok(item);
    assert.equal(item.id, 'openfoodfacts-0815871010009');
    assert.equal(item.sourceSiteId, 'openfoodfacts');
    assert.equal(item.barcode, '0815871010009');
    assert.deepEqual(item.per100g, { calories: 564, protein: 7.1, carbs: 52.9, fat: 35.3 }); // roundMacros: 1 decimal
    assert.ok(item.name.includes('Potato chips'));
    assert.ok(item.units.some((u) => u.grams === 28), 'serving 28.35 g => 28 g unit');
    assert.equal(item.sourceLastmod, '1752468866');
    assert.equal(item.sourceUrl, 'https://world.openfoodfacts.org/product/0815871010009');
  });

  it('prefers the Hebrew name', () => {
    const item = mapOffDumpRecord({ ...LAYS, product_name_he: 'צ׳יפס' })!;
    assert.ok(item.name.startsWith('צ׳יפס'));
  });

  it('rejects records without a name, code or any of the four macros', () => {
    assert.equal(mapOffDumpRecord({ ...LAYS, product_name: '', product_name_en: '' }), null);
    assert.equal(mapOffDumpRecord({ ...LAYS, code: '' }), null);
    assert.equal(mapOffDumpRecord({ ...LAYS, nutriments: { 'energy-kcal_100g': 100 } }), null);
    assert.equal(mapOffDumpRecord({ ...LAYS, nutriments: {} }), null);
  });
});

describe('OFF dump kJ fallback and rejection reasons', () => {
  it('converts kJ to kcal when energy-kcal_100g is missing', () => {
    const rec = {
      ...LAYS,
      nutriments: { energy_100g: 2360, proteins_100g: 7, carbohydrates_100g: 52, fat_100g: 35 },
    };
    const item = mapOffDumpRecord(rec)!;
    assert.ok(item);
    assert.equal(item.per100g.calories, 564, '2360 kJ / 4.184 = 564.05, rounded to whole kcal by roundMacros');
  });

  it('prefers an explicit kcal value over the kJ conversion', () => {
    const item = mapOffDumpRecord({
      ...LAYS,
      nutriments: { ...LAYS.nutriments, energy_100g: 9999 },
    })!;
    assert.equal(item.per100g.calories, 564);
  });

  it('reports the first missing field', () => {
    assert.equal(classifyOffDumpRejection({ ...LAYS, code: '' }), 'no_code');
    assert.equal(classifyOffDumpRejection({ ...LAYS, product_name: '', product_name_en: '' }), 'no_name');
    assert.equal(classifyOffDumpRejection({ ...LAYS, nutriments: {} }), 'no_kcal');
    assert.equal(
      classifyOffDumpRejection({ ...LAYS, nutriments: { 'energy-kcal_100g': 1 } }),
      'no_protein'
    );
    assert.equal(
      classifyOffDumpRejection({ ...LAYS, nutriments: { 'energy-kcal_100g': 1, proteins_100g: 1 } }),
      'no_carbs'
    );
    assert.equal(
      classifyOffDumpRejection({
        ...LAYS,
        nutriments: { 'energy-kcal_100g': 1, proteins_100g: 1, carbohydrates_100g: 1 },
      }),
      'no_fat'
    );
    assert.equal(classifyOffDumpRejection(LAYS), null);
  });

  it('importOffDumpLines aggregates rejection reasons', async () => {
    const mkLine = (r: OffDumpRecord) => JSON.stringify(r);
    async function* g() {
      yield mkLine({ ...LAYS, code: '1111111', nutriments: {} });
      yield mkLine({ ...LAYS, code: '2222222', nutriments: {} });
      yield mkLine({ ...LAYS, code: '3333333', nutriments: { 'energy-kcal_100g': 1 } });
    }
    const stats = await importOffDumpLines({
      lines: g(),
      onBatch: async (items) => ({ savedCount: items.length }),
    });
    assert.deepEqual(stats.rejectedReasons, { no_kcal: 2, no_protein: 1 });
  });
});

describe('OFF dump image URL', () => {
  it('folder layout: left-pad to 13, split 3/3/3/rest (matches real URLs)', () => {
    assert.equal(offImageFolder('80176800'), '000/008/017/6800');
    assert.equal(offImageFolder('0815871010009'), '081/587/101/0009');
    assert.equal(offImageFolder('7290004131074'), '729/000/413/1074');
  });

  it('builds the 200px front URL from images.selected.front rev', () => {
    assert.equal(
      buildOffFrontImageUrl(LAYS, LAYS.code!),
      'https://images.openfoodfacts.org/images/products/081/587/101/0009/front_en.8.200.jpg'
    );
  });

  it('prefers Hebrew, falls back to other languages, and is undefined without a selected front image', () => {
    const he = { ...LAYS, images: { selected: { front: { en: { rev: '8' }, he: { rev: '3' } } } } };
    assert.match(buildOffFrontImageUrl(he, LAYS.code!)!, /front_he\.3\.200\.jpg$/);
    const fr = { ...LAYS, lang: 'xx', images: { selected: { front: { fr: { rev: '5' } } } } };
    assert.match(buildOffFrontImageUrl(fr, LAYS.code!)!, /front_fr\.5\.200\.jpg$/);
    assert.equal(buildOffFrontImageUrl({ ...LAYS, images: { selected: {} } }, LAYS.code!), undefined);
    assert.equal(buildOffFrontImageUrl({ ...LAYS, images: undefined }, LAYS.code!), undefined);
  });
});

describe('OFF dump line filter', () => {
  it('only keeps products whose countries_tags contain en:israel', () => {
    assert.ok(parseIsraeliOffLine(line(LAYS)));
    assert.equal(parseIsraeliOffLine(line({ ...LAYS, countries_tags: ['en:france'] })), null);
    // substring appears in an unrelated field only
    assert.equal(
      parseIsraeliOffLine(line({ ...LAYS, countries_tags: ['en:france'], origins_tags: ['en:israel'] })),
      null
    );
    assert.equal(parseIsraeliOffLine('not json "en:israel"'), null);
    assert.equal(parseIsraeliOffLine(line({ code: '1', countries_tags: ['en:germany'] })), null);
  });
});

async function* gen(lines: string[]) {
  for (const l of lines) yield l;
}

describe('importOffDumpLines', () => {
  const mk = (code: string, israel = true, withMacros = true): OffDumpRecord => ({
    ...LAYS,
    code,
    countries_tags: israel ? ['en:israel'] : ['en:spain'],
    nutriments: withMacros ? LAYS.nutriments : {},
  });

  it('filters, maps and batches; counts rejected products', async () => {
    const batches: string[][] = [];
    const lines = [
      line(mk('1111111')),
      line(mk('2222222', false)),
      line(mk('3333333', true, false)),
      line(mk('4444444')),
      line(mk('5555555')),
    ];
    const stats = await importOffDumpLines({
      lines: gen(lines),
      batchSize: 2,
      onBatch: async (items) => {
        batches.push(items.map((i) => i.barcode!));
        return { savedCount: items.length };
      },
    });
    assert.equal(stats.scannedLines, 5);
    assert.equal(stats.israeliProducts, 4);
    assert.equal(stats.mappedItems, 3);
    assert.equal(stats.rejectedIncomplete, 1);
    assert.equal(stats.savedCount, 3);
    assert.deepEqual(batches, [['1111111', '4444444'], ['5555555']]);
  });

  it('stops early on maxIsraeliProducts', async () => {
    const stats = await importOffDumpLines({
      lines: gen([line(mk('1111111')), line(mk('2222222')), line(mk('3333333'))]),
      maxIsraeliProducts: 2,
      onBatch: async (items) => ({ savedCount: items.length }),
    });
    assert.equal(stats.stoppedEarly, true);
    assert.equal(stats.mappedItems, 2);
  });
});

describe('runOffDumpImport (gzip stream end-to-end, dry run)', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('streams a gzip jsonl response and counts Israeli products without touching the DB', async () => {
    const jsonl = [
      line({ ...LAYS, code: '1111111' }),
      line({ ...LAYS, code: '2222222', countries_tags: ['en:germany'] }),
      line({ ...LAYS, code: '3333333', nutriments: {} }),
      line({ ...LAYS, code: '4444444' }),
    ].join('\n');
    const gz = zlib.gzipSync(Buffer.from(jsonl));
    globalThis.fetch = (async () => new Response(gz, { status: 200 })) as typeof fetch;
    const res = (await runOffDumpImport({ dryRun: true })) as {
      failure?: string;
      stats?: { scannedLines: number; israeliProducts: number; mappedItems: number };
    };
    assert.equal(res.failure, undefined);
    assert.equal(res.stats?.scannedLines, 4);
    assert.equal(res.stats?.israeliProducts, 3);
    assert.equal(res.stats?.mappedItems, 2);
  });

  it('reports an HTTP failure instead of throwing', async () => {
    globalThis.fetch = (async () => new Response('nope', { status: 503 })) as typeof fetch;
    const res = (await runOffDumpImport({ dryRun: true })) as { failure?: string };
    assert.match(res.failure || '', /HTTP 503/);
  });
});

describe('OFF dump rejections -> skipped-items inspector samples', () => {
  it('maps each rejection reason to a dashboard reason', () => {
    assert.equal(OFF_REJECT_TO_SKIP_REASON.no_kcal, 'no_nutrition_block');
    assert.equal(OFF_REJECT_TO_SKIP_REASON.no_protein, 'missing_macro_labels');
    assert.equal(OFF_REJECT_TO_SKIP_REASON.no_carbs, 'missing_macro_labels');
    assert.equal(OFF_REJECT_TO_SKIP_REASON.no_fat, 'missing_macro_labels');
    assert.equal(OFF_REJECT_TO_SKIP_REASON.no_name, 'parse_error');
    assert.equal(OFF_REJECT_TO_SKIP_REASON.unknown, 'invalid_macro_values');
  });

  it('records a rich sample (barcode, brand, macros found, OFF link, image, Hebrew explanation)', () => {
    const c = new SkippedSampleCollector(undefined, { maxPerReason: 10, maxTotal: 70 });
    recordOffDumpRejection(c, { ...LAYS, nutriments: { 'energy-kcal_100g': 564, proteins_100g: 7 } }, 'no_carbs');
    assert.equal(c.samples.length, 1);
    const sm = c.samples[0];
    assert.equal(sm.reason, 'missing_macro_labels');
    assert.equal(sm.sourceSiteId, 'openfoodfacts');
    assert.equal(sm.barcode, '0815871010009');
    assert.equal(sm.brand, "Lay's");
    assert.equal(sm.sourceUrl, 'https://world.openfoodfacts.org/product/0815871010009');
    assert.match(sm.sourceImageUrl || '', /front_en\.8\.200\.jpg$/);
    assert.deepEqual(sm.extractedMacros, { calories: 564, protein: 7, carbs: null, fat: null });
    assert.match(sm.detailError || '', /פחמימות/);
  });

  it('uses the barcode as the title when the product has no name', () => {
    const c = new SkippedSampleCollector(undefined, { maxPerReason: 10, maxTotal: 70 });
    recordOffDumpRejection(c, { ...LAYS, product_name: '', product_name_en: '' }, 'no_name');
    assert.equal(c.samples[0].title, 'ברקוד 0815871010009');
  });

  it('caps samples per reason but keeps exact totals; ignored titles are not recorded', () => {
    const ignored = buildIgnoredTitleSet([
      { normalizedTitle: 'potato chips', title: 'Potato chips', addedAt: new Date().toISOString() },
    ]);
    const c = new SkippedSampleCollector(ignored, { maxPerReason: 10, maxTotal: 70 });
    for (let i = 0; i < 25; i++) {
      recordOffDumpRejection(c, { ...LAYS, code: String(1000000 + i), product_name: `מוצר ${i}`, product_name_en: '', nutriments: {} }, 'no_kcal');
    }
    recordOffDumpRejection(c, { ...LAYS, nutriments: {} }, 'no_kcal'); // "Potato chips" is ignored
    assert.equal(c.reasonCounts.no_nutrition_block, 25);
    assert.equal(c.samples.length, 10);
    assert.equal(c.ignoredSkippedCount, 1);
  });

  it('importOffDumpLines reports every rejected product to onRejected', async () => {
    const seen: string[] = [];
    async function* g() {
      yield JSON.stringify({ ...LAYS, code: '1111111', nutriments: {} });
      yield JSON.stringify({ ...LAYS, code: '2222222', product_name: '', product_name_en: '' });
      yield JSON.stringify({ ...LAYS, code: '3333333' });
    }
    await importOffDumpLines({
      lines: g(),
      onBatch: async (items) => ({ savedCount: items.length }),
      onRejected: (rec, reason) => seen.push(`${rec.code}:${reason}`),
    });
    assert.deepEqual(seen, ['1111111:no_kcal', '2222222:no_name']);
  });

  it('runOffDumpImport (dry run) collects diagnostics samples for rejected products', async () => {
    const jsonl = [
      JSON.stringify({ ...LAYS, code: '1111111' }),
      JSON.stringify({ ...LAYS, code: '3333333', nutriments: {} }),
    ].join('\n');
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(zlib.gzipSync(Buffer.from(jsonl)), { status: 200 })) as typeof fetch;
    try {
      const res = (await runOffDumpImport({ dryRun: true })) as { diagnosticsSamples?: number };
      assert.equal(res.diagnosticsSamples, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
