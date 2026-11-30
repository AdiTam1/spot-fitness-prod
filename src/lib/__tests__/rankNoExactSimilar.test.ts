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
before(async () => {
  ({ rankNoExactSimilar } = await import('../barcodeLookup'));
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
