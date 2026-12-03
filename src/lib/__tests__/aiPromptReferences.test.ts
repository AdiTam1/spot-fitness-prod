import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCatalogReferenceBlock,
  selectTrustedReferences,
  splitMealPhrases,
} from '../aiPromptReferences';
import type { FoodCatalogItem } from '@/types/nutrition';

const scraped = (id: string, name: string, calories: number, site: string, protein = 5): FoodCatalogItem => ({
  id, name, category: 'x', per100g: { calories, protein, carbs: 10, fat: 2 },
  units: [{ label: '100 גרם', grams: 100 }], source: 'scraper', sourceSiteId: site as FoodCatalogItem['sourceSiteId'],
});

describe('splitMealPhrases', () => {
  it('drops quantities and splits on commas / ו / עם', () => {
    const p = splitMealPhrases('2 ביצים, 150 גרם אורז ופיתה עם חומוס');
    assert.ok(p.includes('ביצים'));
    assert.ok(p.includes('אורז'));
    assert.ok(p.includes('חומוס'));
  });
});

describe('selectTrustedReferences', () => {
  it('rejects a lone scraped row, accepts when two independent sources agree (one slot, deduplicated by name)', () => {
    const lone = scraped('a', 'גבינת שמנת מיוחדת', 80, 'victory');
    assert.equal(selectTrustedReferences('גבינת שמנת מיוחדת', [lone]).length, 0);
    const second = { ...scraped('b', 'גבינת שמנת מיוחדת', 82, 'tara'), source: 'openfoodfacts' as const };
    assert.equal(selectTrustedReferences('גבינת שמנת מיוחדת', [lone, second]).length, 1);
  });
  it('never offers a row that fails integrity, even from a curated source', () => {
    const bad: FoodCatalogItem = { ...scraped('c', 'גבינת שמנת מיוחדת', 900, 'victory'), source: 'moh' };
    assert.equal(selectTrustedReferences('גבינת שמנת מיוחדת', [bad]).length, 0);
  });
});

describe('buildCatalogReferenceBlock', () => {
  it('survives a failing search and returns an empty block when nothing is trusted', async () => {
    const r = await buildCatalogReferenceBlock('גבינת שמנת מיוחדת', {
      search: async () => { throw new Error('db down'); },
    });
    assert.equal(r.block, '');
  });
  it('includes built-in Israeli rows with a hint that references are optional', async () => {
    const r = await buildCatalogReferenceBlock('אורז בסמטי לבן מבושל', { search: async () => [] });
    assert.ok(r.items.some((i) => i.id === 'basmati-rice-cooked'));
    assert.ok(r.block.includes('לעזר בלבד'));
  });
});

import { rankCustomFoodsForPrompt } from '../aiPromptReferences';

describe('rankCustomFoodsForPrompt', () => {
  const mk = (n: number): FoodCatalogItem[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `p${i}`, name: i === 60 ? 'חטיף חלבון שוקולד בראוני' : `מוצר אישי מספר${i}`, category: 'x',
      per100g: { calories: 100, protein: 5, carbs: 10, fat: 2 }, units: [], source: 'custom',
    }));
  it('brings a relevant product from far down the list into the first 35', () => {
    const list = mk(80);
    const out = rankCustomFoodsForPrompt(list, 'אכלתי חטיף חלבון בראוני');
    assert.equal(out.length, 35);
    assert.equal(out[0].id, 'p60');
    assert.equal(new Set(out.map((o) => o.id)).size, 35);
  });
  it('keeps list order without text and never exceeds max', () => {
    const list = mk(80);
    assert.deepEqual(rankCustomFoodsForPrompt(list, '').map((o) => o.id), list.slice(0, 35).map((o) => o.id));
    assert.equal(rankCustomFoodsForPrompt(list, 'משהו').length, 35);
  });
});
