import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCatalogReferenceBlock,
  isPromptReferencesEnabled,
  selectHistoryReferences,
  selectReferenceCandidates,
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
  it('survives a failing search and returns an empty block when there is nothing to offer', async () => {
    const r = await buildCatalogReferenceBlock('גבינת שמנת מיוחדת', {
      search: async () => { throw new Error('db down'); },
    });
    assert.equal(r.block, '');
  });
  it('offers an uncorroborated scraped row with a "single source" label, unless strict mode is requested', async () => {
    const lone = scraped('a', 'גבינת שמנת מיוחדת', 80, 'victory');
    const open = await buildCatalogReferenceBlock('גבינת שמנת מיוחדת', { search: async () => [lone] });
    assert.ok(open.block.includes('מקור יחיד לא מאומת'));
    assert.deepEqual(Object.keys(open.codes), ['R1']);
    assert.ok(open.block.includes('"valueBasis"'));
    const strict = await buildCatalogReferenceBlock('גבינת שמנת מיוחדת', {
      search: async () => [lone],
      includeSingleSource: false,
    });
    assert.equal(strict.block, '');
  });
  it('asks for judgement: the database is sometimes very accurate and sometimes not', async () => {
    const r = await buildCatalogReferenceBlock('אורז בסמטי לבן מבושל', { search: async () => [] });
    assert.ok(r.block.includes('מדויק ואמין מאוד'));
    assert.ok(r.block.includes('נדרש שיקול דעת'));
    assert.equal(r.block.includes('אינו אמין'), false);
    assert.ok(r.block.includes('מצב הכנה אחר'));
  });
  it('photo-only: history items are offered with H codes, and only when there is no typed text', async () => {
    const hist = selectHistoryReferences(
      {
        '2026-12-01': { meals: { m1: { items: [
          { id: 'x', name: 'יוגורט חלבון', per100g: { calories: 60, protein: 10, carbs: 4, fat: 0.5 }, source: 'barcode' } as never,
          { id: 'y', name: 'ניחוש', per100g: { calories: 100, protein: 5, carbs: 10, fat: 2 }, source: 'ai-photo' } as never,
        ] } } },
      },
      { now: new Date('2026-12-03T00:00:00Z') }
    );
    assert.equal(hist.length, 1, 'AI-estimated rows are excluded');
    const withText = await buildCatalogReferenceBlock('אורז בסמטי לבן מבושל', { search: async () => [], history: hist });
    assert.equal(withText.block.includes('H1'), false);
    const photoOnly = await buildCatalogReferenceBlock('', { search: async () => [], history: hist });
    assert.ok(photoOnly.block.includes('H1.'));
    assert.equal(photoOnly.codes.H1, 'hist:יוגורט חלבון');
  });
  it('is ON by default and the kill switch turns it off', () => {
    const prev = process.env.AI_PROMPT_REFERENCES;
    try {
      delete process.env.AI_PROMPT_REFERENCES;
      assert.equal(isPromptReferencesEnabled(), true);
      process.env.AI_PROMPT_REFERENCES = '0';
      assert.equal(isPromptReferencesEnabled(), false);
    } finally {
      if (prev === undefined) delete process.env.AI_PROMPT_REFERENCES;
      else process.env.AI_PROMPT_REFERENCES = prev;
    }
  });
  it('includes built-in Israeli rows with a hint that references are optional', async () => {
    const r = await buildCatalogReferenceBlock('אורז בסמטי לבן מבושל', { search: async () => [] });
    assert.ok(r.items.some((i) => i.id === 'basmati-rice-cooked'));
    assert.ok(r.block.includes('לעזר בלבד'));
  });
});

describe('selectReferenceCandidates', () => {
  it('labels trust levels and never offers integrity-failing rows', () => {
    const lone = scraped('a', 'גבינת שמנת מיוחדת', 80, 'victory');
    assert.equal(selectReferenceCandidates('גבינת שמנת מיוחדת', [lone])[0].trust, 'single');
    const second = { ...scraped('b', 'גבינת שמנת מיוחדת', 82, 'tara'), source: 'openfoodfacts' as const };
    assert.equal(selectReferenceCandidates('גבינת שמנת מיוחדת', [lone, second])[0].trust, 'corroborated');
    const bad: FoodCatalogItem = { ...scraped('c', 'גבינת שמנת מיוחדת', 900, 'victory') };
    assert.equal(selectReferenceCandidates('גבינת שמנת מיוחדת', [bad]).length, 0);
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
