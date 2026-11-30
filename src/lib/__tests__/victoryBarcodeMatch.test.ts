import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pickVictoryBarcodeMatch } from '../scrapers/israeliScrapers';
import type { FoodCatalogItem } from '../../types/nutrition';

const CODE = '7290017928395';
const item = (id: string, barcode?: string): FoodCatalogItem =>
  ({
    id,
    name: id,
    category: 'x',
    barcode,
    per100g: { calories: 100, protein: 1, carbs: 1, fat: 1 },
    units: [{ label: '100 גרם', grams: 100 }],
  }) as FoodCatalogItem;

describe('pickVictoryBarcodeMatch', () => {
  it('prefers an exact barcode match, even when it is not the first hit', () => {
    const hit = pickVictoryBarcodeMatch([item('other', '7290000000001'), item('right', CODE)], CODE);
    assert.equal(hit?.id, 'right');
  });

  it('does not trust a hit without a scraped barcode (site search returns look-alikes)', () => {
    assert.equal(pickVictoryBarcodeMatch([item('no-barcode'), item('also-none')], CODE), null);
  });

  it('rejects a same-brand product with a DIFFERENT barcode (the production false positive)', () => {
    assert.equal(pickVictoryBarcodeMatch([item('other', '7290017928098')], '7290017928395'), null);
  });

  it('treats UPC-A / EAN-13 spellings as the same barcode', () => {
    const hit = pickVictoryBarcodeMatch([item('upc', '012345678905')], '0012345678905');
    assert.equal(hit?.id, 'upc');
  });

  it('returns null for no hits', () => {
    assert.equal(pickVictoryBarcodeMatch([], CODE), null);
  });
});
