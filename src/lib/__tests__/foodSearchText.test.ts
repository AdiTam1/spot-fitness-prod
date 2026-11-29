import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ISRAELI_FOOD_SYNONYM_GROUPS,
  expandQueryWithFoodSynonyms,
  normalizeSemanticQueryText,
  scoreSynonymTextMatch,
} from '../foodSynonyms';
import {
  canonicalizeBrandName,
  getBrandSearchTerms,
  isScraperPlaceholderBrand,
  matchesBrandSelection,
} from '../foodBrands';

describe('normalizeSemanticQueryText', () => {
  it('lowercases, strips punctuation/quotes and collapses whitespace', () => {
    assert.equal(normalizeSemanticQueryText('  Olive-Oil,  "Extra"  '), 'olive oil extra');
    assert.equal(normalizeSemanticQueryText("ג'בטה / פיתה"), 'ג בטה פיתה');
  });

  it('decodes common HTML entities from scraped text', () => {
    assert.equal(normalizeSemanticQueryText('Ben &amp; Jerry&apos;s'), 'ben & jerry s');
    assert.equal(normalizeSemanticQueryText('&quot;milk&quot;'), 'milk');
  });

  it('is safe on empty/nullish input and idempotent', () => {
    assert.equal(normalizeSemanticQueryText(''), '');
    assert.equal(normalizeSemanticQueryText(undefined as unknown as string), '');
    const once = normalizeSemanticQueryText('A - B , C');
    assert.equal(normalizeSemanticQueryText(once), once);
  });
});

describe('synonym expansion', () => {
  it('returns [] for too-short queries', () => {
    assert.deepEqual(expandQueryWithFoodSynonyms(''), []);
    assert.deepEqual(expandQueryWithFoodSynonyms('a'), []);
  });

  it('always includes the normalized query first and respects maxVariants', () => {
    const out = expandQueryWithFoodSynonyms('  Olive Oil ', 3);
    assert.equal(out[0], 'olive oil');
    assert.ok(out.length <= 3);
    assert.equal(new Set(out).size, out.length, 'no duplicates');
  });

  it('expands every term of a known synonym group to its siblings', () => {
    const group = ISRAELI_FOOD_SYNONYM_GROUPS.find((g) => g.length >= 2)!;
    const [a, b] = group.map((t) => normalizeSemanticQueryText(t));
    const out = expandQueryWithFoodSynonyms(a, 8);
    assert.ok(out.includes(b), `${a} should expand to ${b}`);
  });

  it('keeps unknown queries unchanged', () => {
    assert.deepEqual(expandQueryWithFoodSynonyms('zzzqqq xyzzy'), ['zzzqqq xyzzy']);
  });

  it('scoreSynonymTextMatch is 0 without a synonym and higher for exact synonym hits', () => {
    assert.equal(scoreSynonymTextMatch('zzzqqq', 'anything'), 0);
    assert.equal(scoreSynonymTextMatch('', 'x'), 0);
    const group = ISRAELI_FOOD_SYNONYM_GROUPS.find((g) => g.length >= 2)!;
    const [a, b] = group.map((t) => normalizeSemanticQueryText(t));
    const exact = scoreSynonymTextMatch(a, b);
    const partial = scoreSynonymTextMatch(a, `${b} משהו אחר`);
    assert.ok(exact >= partial && exact > 0, `exact ${exact} partial ${partial}`);
  });
});

describe('brand helpers', () => {
  it('treats empty and scraper-store names as non-brands', () => {
    assert.equal(canonicalizeBrandName(''), undefined);
    assert.equal(canonicalizeBrandName(null), undefined);
    assert.equal(isScraperPlaceholderBrand(''), true);
    assert.equal(isScraperPlaceholderBrand(undefined), true);
  });

  it('rejects numeric/size noise as a brand', () => {
    assert.equal(canonicalizeBrandName('500 גרם'), undefined);
    assert.equal(canonicalizeBrandName('x'), undefined);
  });

  it('canonicalization is idempotent', () => {
    for (const raw of ['אסם', 'Allin', 'תנובה', 'Some Unknown Brand']) {
      const once = canonicalizeBrandName(raw);
      if (once) assert.equal(canonicalizeBrandName(once), once, raw);
    }
  });

  it('getBrandSearchTerms includes the original and is empty for blanks', () => {
    assert.deepEqual(getBrandSearchTerms(''), []);
    const terms = getBrandSearchTerms('Some Unknown Brand');
    assert.ok(terms.includes('Some Unknown Brand'));
  });

  it('matchesBrandSelection: no/all selection matches everything', () => {
    assert.equal(matchesBrandSelection({ name: 'x' }, undefined), true);
    assert.equal(matchesBrandSelection({ name: 'x' }, 'all'), true);
  });

  it('matchesBrandSelection matches explicit brand case-insensitively and rejects others', () => {
    assert.equal(matchesBrandSelection({ brand: 'Some Unknown Brand', name: 'milk' }, 'some unknown brand'), true);
    assert.equal(matchesBrandSelection({ brand: 'Other Co', name: 'milk' }, 'Some Unknown Brand'), false);
  });
});
