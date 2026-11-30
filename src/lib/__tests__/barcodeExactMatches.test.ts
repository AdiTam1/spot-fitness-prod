import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FoodCatalogItem } from '../../types/nutrition';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-exact-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL']) delete env[k];

let mergeExactMatches: typeof import('../barcodeSearchServer').mergeExactMatches;
let compareExactMatches: typeof import('../barcodeLookup').compareExactMatches;

before(async () => {
  ({ mergeExactMatches } = await import('../barcodeSearchServer'));
  ({ compareExactMatches } = await import('../barcodeLookup'));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const CODE = '7290000066318';

function item(over: Partial<FoodCatalogItem> & { id: string }): FoodCatalogItem {
  return {
    name: 'יוגורט',
    category: 'מוצרי חלב',
    barcode: CODE,
    per100g: { calories: 60, protein: 5, carbs: 6, fat: 2 },
    units: [{ label: '100 גרם', grams: 100 }],
    source: 'scraper',
    sourceSiteId: 'shufersal',
    ...over,
  } as FoodCatalogItem;
}

describe('compareExactMatches', () => {
  it('orders custom > complete macros > package unit > image > source trust > popularity > id', () => {
    const custom = item({ id: 'c', source: 'custom', sourceSiteId: undefined });
    const off = item({ id: 'off', source: 'openfoodfacts', sourceSiteId: 'openfoodfacts' });
    const retailerWithPkg = item({ id: 'r-pkg', units: [{ label: 'חבילה (200 גרם)', grams: 200 }] });
    const retailerImg = item({ id: 'r-img', sourceImageUrl: 'https://x/y.jpg' });
    const retailerPlain = item({ id: 'r-plain' });
    const incomplete = item({
      id: 'z-incomplete',
      per100g: { calories: 0, protein: 0, carbs: 0, fat: 0 },
      source: 'local',
      sourceSiteId: undefined,
    });
    const sorted = [off, incomplete, retailerPlain, retailerImg, retailerWithPkg, custom]
      .sort(compareExactMatches)
      .map((i) => i.id);
    assert.deepEqual(sorted, ['c', 'r-pkg', 'r-img', 'r-plain', 'off', 'z-incomplete']);
  });

  it('is deterministic for any input order (final id tiebreak)', () => {
    const a = item({ id: 'a', pickCount: 3 });
    const b = item({ id: 'b', pickCount: 3 });
    const c = item({ id: 'c', pickCount: 3 });
    const expected = [a, b, c].map((i) => i.id);
    for (const perm of [[a, b, c], [c, b, a], [b, c, a], [c, a, b]]) {
      assert.deepEqual([...perm].sort(compareExactMatches).map((i) => i.id), expected);
    }
  });
});

describe('mergeExactMatches', () => {
  it('keeps items with different values as separate results (conflicts stay visible)', () => {
    const shufersal = item({ id: 'shufersal-P_' + CODE, per100g: { calories: 60, protein: 5, carbs: 6, fat: 2 } });
    const off = item({
      id: 'openfoodfacts-' + CODE,
      source: 'openfoodfacts',
      sourceSiteId: 'openfoodfacts',
      per100g: { calories: 72, protein: 4, carbs: 8, fat: 3 },
    });
    const merged = mergeExactMatches(CODE, [off], [shufersal]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].id, shufersal.id, 'retailer outranks OFF');
  });

  it('merges same name + same kcal from two sources into one card with unioned units', () => {
    const a = item({ id: 'a', units: [{ label: '100 גרם', grams: 100 }] });
    const b = item({
      id: 'b',
      source: 'openfoodfacts',
      sourceSiteId: 'openfoodfacts',
      units: [{ label: 'חבילה שלמה (250 גרם)', grams: 250 }, { label: '100 גרם', grams: 100 }],
    });
    const merged = mergeExactMatches(CODE, [a], [b]);
    assert.equal(merged.length, 1);
    assert.ok(merged[0].units.some((u) => u.grams === 250));
    assert.ok(merged[0].units.some((u) => u.grams === 100));
  });

  it('treats UPC-A and EAN-13 spellings of one GTIN as the same barcode and drops other barcodes', () => {
    const upc = item({ id: 'upc', barcode: '012345678905' });
    const ean = item({ id: 'ean', barcode: '0012345678905', name: 'אחר', per100g: { calories: 99, protein: 1, carbs: 1, fat: 1 } });
    const other = item({ id: 'other', barcode: '012345678912' });
    const merged = mergeExactMatches('0012345678905', [upc, ean, other]);
    assert.deepEqual(merged.map((i) => i.id).sort(), ['ean', 'upc']);
  });
});
