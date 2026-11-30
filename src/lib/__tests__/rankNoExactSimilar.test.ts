import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FoodCatalogItem } from '../../types/nutrition';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-rank-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL']) {
  delete (process.env as Record<string, string | undefined>)[k];
}

let rankNoExactSimilar: typeof import('../barcodeLookup').rankNoExactSimilar;
let mergeNoExactSimilarTiers: typeof import('../barcodeLookup').mergeNoExactSimilarTiers;
before(async () => {
  ({ rankNoExactSimilar, mergeNoExactSimilarTiers } = await import('../barcodeLookup'));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const CODE = '7290017928395';
const item = (id: string, barcode: string | undefined, over: Partial<FoodCatalogItem> = {}): FoodCatalogItem =>
  ({
    id,
    name: over.name || id,
    category: 'x',
    barcode,
    per100g: { calories: 300, protein: 5, carbs: 50, fat: 8 },
    units: [{ label: '100 גרם', grams: 100 }],
    ...over,
  }) as FoodCatalogItem;

describe('rankNoExactSimilar', () => {
  it('orders by the longest shared barcode prefix, barcode-less look-alikes last', () => {
    const ranked = rankNoExactSimilar(
      CODE,
      [
        item('far', '7290000066318'),
        item('no-barcode', undefined),
        item('near', '7290017928098'),
        item('mid', '7290017920001'),
      ],
      10
    );
    assert.deepEqual(ranked.map((i) => i.id), ['near', 'mid', 'far', 'no-barcode']);
  });

  it('never returns the scanned barcode itself and drops duplicates (same id or same name+kcal)', () => {
    const ranked = rankNoExactSimilar(
      CODE,
      [
        item('self', '07290017928395'),
        item('a', '7290017928098', { name: 'שטוחלה' }),
        item('a', '7290017928098', { name: 'שטוחלה' }),
        item('b', '7290017928111', { name: 'שטוחלה' }),
      ],
      10
    );
    assert.deepEqual(ranked.map((i) => i.id), ['a']);
  });

  it('applies the limit and is deterministic', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      item(`p${String(i).padStart(2, '0')}`, `72900179280${String(i % 10)}${i % 7}`, { name: `n${i}` })
    );
    const a = rankNoExactSimilar(CODE, many, 24).map((i) => i.id);
    const b = rankNoExactSimilar(CODE, [...many].reverse(), 24).map((i) => i.id);
    assert.equal(a.length, 24);
    assert.deepEqual(a, b);
  });
});

describe('mergeNoExactSimilarTiers', () => {
  it('puts barcode-close products first, then name-similar ones in their own order', () => {
    const merged = mergeNoExactSimilarTiers(
      CODE,
      [item('near', '7290017928098'), item('far', '7290000066318')],
      [item('name-b', '4000000000017', { name: 'b' }), item('name-a', '5000000000012', { name: 'a' })],
      10
    );
    assert.deepEqual(merged.map((i) => i.id), ['near', 'far', 'name-b', 'name-a']);
  });

  it('does not repeat a product already in tier 1 and respects the limit', () => {
    const merged = mergeNoExactSimilarTiers(
      CODE,
      [item('near', '7290017928098', { name: 'שטוחלה' })],
      [
        item('near', '7290017928098', { name: 'שטוחלה' }),
        item('same-name', '4000000000017', { name: 'שטוחלה' }),
        item('x', '4000000000024', { name: 'x' }),
        item('y', '4000000000031', { name: 'y' }),
      ],
      3
    );
    assert.deepEqual(merged.map((i) => i.id), ['near', 'x', 'y']);
  });

  it('never returns the scanned barcode', () => {
    const merged = mergeNoExactSimilarTiers(CODE, [], [item('self', CODE)], 5);
    assert.deepEqual(merged, []);
  });
});
