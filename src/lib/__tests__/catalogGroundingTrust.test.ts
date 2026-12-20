import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assessMacroIntegrity } from '../catalogIntegrity';
import {
  decideCatalogAcceptance,
  groundAndNormalizeAiItemsWithAudit,
} from '../aiFoodGrounding';
import type { FoodCatalogItem, LoggedFoodItem } from '@/types/nutrition';

const row = (
  id: string,
  name: string,
  calories: number,
  extra: Partial<FoodCatalogItem> = {}
): FoodCatalogItem => ({
  id,
  name,
  category: 'x',
  per100g: { calories, protein: 5, carbs: 10, fat: 2 },
  units: [{ label: '100 גרם', grams: 100 }],
  source: 'scraper',
  sourceSiteId: 'victory' as FoodCatalogItem['sourceSiteId'],
  ...extra,
});

describe('assessMacroIntegrity', () => {
  it('accepts a normal row and a true zero row', () => {
    assert.equal(assessMacroIntegrity({ calories: 130, protein: 2.7, carbs: 28, fat: 0.3 }).ok, true);
    assert.equal(assessMacroIntegrity({ calories: 0, protein: 0, carbs: 0, fat: 0 }, 'מים').ok, true);
  });
  it('rejects impossible ranges, macro sums over 115 and energy that 4/4/9 cannot explain', () => {
    assert.deepEqual(assessMacroIntegrity({ calories: 120, protein: 130, carbs: 0, fat: 0 }).issues, ['invalid_range']);
    assert.ok(assessMacroIntegrity({ calories: 500, protein: 60, carbs: 60, fat: 10 }).issues.includes('macro_sum_over_115'));
    assert.ok(assessMacroIntegrity({ calories: 700, protein: 5, carbs: 10, fat: 2 }).issues.includes('energy_mismatch'));
  });
  it('allows alcohol energy above the 4/4/9 sum only for alcohol names', () => {
    const wine = { calories: 85, protein: 0.1, carbs: 2.6, fat: 0 };
    assert.equal(assessMacroIntegrity(wine, 'יין אדום').ok, true);
    assert.equal(assessMacroIntegrity(wine, 'לחם').ok, false);
  });
});

describe('decideCatalogAcceptance', () => {
  const model = { calories: 100, protein: 5, carbs: 10, fat: 2 };
  it('custom products always win', () => {
    const d = decideCatalogAcceptance({
      queryName: 'x', geminiPer100g: model, candidate: row('c', 'x', 400, { source: 'custom' }), others: [],
    });
    assert.deepEqual(d, { accept: true, reason: 'custom' });
  });
  it('accepts a row close to the model', () => {
    const d = decideCatalogAcceptance({ queryName: 'x', geminiPer100g: model, candidate: row('a', 'x', 115), others: [] });
    assert.equal(d.reason, 'agrees_with_model');
  });
  it('rejects a far row without a second opinion, accepts it when an independent source agrees', () => {
    const far = row('a', 'x', 170);
    assert.equal(decideCatalogAcceptance({ queryName: 'x', geminiPer100g: model, candidate: far, others: [] }).accept, false);
    const sameSite = row('b', 'x', 172);
    assert.equal(decideCatalogAcceptance({ queryName: 'x', geminiPer100g: model, candidate: far, others: [sameSite] }).accept, false);
    const other = row('c', 'x', 175, { source: 'openfoodfacts', sourceSiteId: undefined });
    const d = decideCatalogAcceptance({ queryName: 'x', geminiPer100g: model, candidate: far, others: [other] });
    assert.deepEqual(d, { accept: true, reason: 'corroborated' });
  });
  it('accepts a far row when its brand is named in the query', () => {
    const d = decideCatalogAcceptance({
      queryName: 'שוקולד עלית', geminiPer100g: model, candidate: row('a', 'שוקולד חלב', 540, { brand: 'עלית' }), others: [],
    });
    assert.equal(d.reason, 'brand_match');
  });
});

describe('grounding keeps model values on uncorroborated disagreement', () => {
  const item = (name: string, grams: number, per100g: LoggedFoodItem['per100g']): LoggedFoodItem => ({
    id: 'i1', name, unitLabel: `${grams} גרם`, quantity: 1, grams,
    per100g,
    macros: {
      calories: Math.round(((per100g?.calories ?? 0) * grams) / 100),
      protein: 0, carbs: 0, fat: 0,
    },
    source: 'ai-text',
  } as LoggedFoodItem);

  it('a generic agreeing row no longer replaces the AI values; a near-identical one is not even offered', async () => {
    const res = await groundAndNormalizeAiItemsWithAudit([
      item('אורז בסמטי לבן מבושל', 150, { calories: 135, protein: 2.7, carbs: 28, fat: 0.3 }),
    ]);
    const d = res.decisions[0];
    assert.equal(d.source, 'gemini');
    assert.equal(d.acceptReason, 'agrees_with_model');
    assert.equal(d.finalPer100g.calories, 135);
    assert.equal(res.items[0].catalogRef, undefined);
    assert.equal(res.items[0].matchedCatalogId, undefined);
  });

  it('an agreeing row that differs by more than 10% is offered as a switchable alternative', async () => {
    const res = await groundAndNormalizeAiItemsWithAudit([
      item('אורז בסמטי לבן מבושל', 150, { calories: 155, protein: 3, carbs: 33, fat: 0.5 }),
    ]);
    const it0 = res.items[0];
    assert.equal(it0.per100g?.calories, 155);
    assert.equal(it0.macros.calories, Math.round(155 * 1.5));
    assert.equal(it0.catalogRef?.applied, false);
    assert.equal(it0.catalogRef?.otherPer100g.calories, 130, 'only the set not shown is stored');
    assert.equal(res.decisions[0].source, 'gemini', 'stats count it as kept model values');
    assert.equal(res.decisions[0].matchedCatalogId, it0.catalogRef?.id);
    assert.ok(it0.catalogRef?.name);
  });

  it('keeps the model values and flags needsReview when the local row is far and nothing corroborates', async () => {
    const res = await groundAndNormalizeAiItemsWithAudit([
      item('אורז בסמטי לבן מבושל', 150, { calories: 200, protein: 4, carbs: 44, fat: 0.5 }),
    ]);
    const d = res.decisions[0];
    assert.equal(d.source, 'gemini');
    assert.equal(d.needsReview, true);
    assert.equal(d.finalPer100g.calories, 200);
    assert.equal(d.rejectedCatalog?.per100g.calories, 130);
  });

  it('when the model was shown references and chose its own estimate or a blend, the catalog does not override it', async () => {
    for (const basis of ['own', 'blend'] as const) {
      const res = await groundAndNormalizeAiItemsWithAudit([
        {
          ...item('אורז בסמטי לבן מבושל', 150, { calories: 135, protein: 2.7, carbs: 28, fat: 0.3 }),
          aiValueBasis: basis,
          aiRefId: 'R1',
        } as LoggedFoodItem,
      ]);
      const d = res.decisions[0];
      assert.equal(d.source, 'gemini', basis);
      assert.equal(d.finalPer100g.calories, 135);
      assert.equal(d.catalogOverrideSkipped, true);
      assert.equal(d.modelValueBasis, basis);
      assert.equal('aiValueBasis' in res.items[0], false, 'transient field is not persisted');
    }
  });

  it('basis "catalog" behaves like before (agreeing local row still applies)', async () => {
    const res = await groundAndNormalizeAiItemsWithAudit([
      {
        ...item('אורז בסמטי לבן מבושל', 150, { calories: 135, protein: 2.7, carbs: 28, fat: 0.3 }),
        aiValueBasis: 'catalog',
      } as LoggedFoodItem,
    ]);
    assert.equal(res.decisions[0].source, 'local_catalog');
    assert.equal(res.decisions[0].modelValueBasis, 'catalog');
  });

  it('label / calorie-tag values win over everything, even a personal product with the same name', async () => {
    const custom = row('mine', 'אורז בסמטי לבן מבושל', 90, { source: 'custom' });
    const res = await groundAndNormalizeAiItemsWithAudit(
      [{ ...item('אורז בסמטי לבן מבושל', 150, { calories: 200, protein: 4, carbs: 44, fat: 0.5 }), aiValueBasis: 'label' } as LoggedFoodItem],
      [custom]
    );
    const d = res.decisions[0];
    assert.equal(d.source, 'gemini');
    assert.equal(d.finalPer100g.calories, 200);
    assert.equal(d.modelValueBasis, 'label');
    assert.equal(d.catalogOverrideSkipped, true);
  });

  it('a personal product still overrides even when the model chose its own estimate', async () => {
    const custom = row('mine', 'אורז בסמטי לבן מבושל', 90, { source: 'custom' });
    const res = await groundAndNormalizeAiItemsWithAudit(
      [{ ...item('אורז בסמטי לבן מבושל', 150, { calories: 200, protein: 4, carbs: 44, fat: 0.5 }), aiValueBasis: 'own' } as LoggedFoodItem],
      [custom]
    );
    assert.equal(res.decisions[0].source, 'custom_catalog');
  });

  it('a personal product still overrides regardless of distance', async () => {
    const custom = row('mine', 'אורז בסמטי לבן מבושל', 90, { source: 'custom' });
    const res = await groundAndNormalizeAiItemsWithAudit(
      [item('אורז בסמטי לבן מבושל', 150, { calories: 200, protein: 4, carbs: 44, fat: 0.5 })],
      [custom]
    );
    assert.equal(res.decisions[0].source, 'custom_catalog');
    assert.equal(res.decisions[0].finalPer100g.calories, 90);
  });
});

import { summarizeGroundingDecisions } from '../aiGroundingStats';
import type { AiGroundingDecisionRecord } from '@/types/nutrition';

describe('summarizeGroundingDecisions', () => {
  const dec = (p: Partial<AiGroundingDecisionRecord>): AiGroundingDecisionRecord => ({
    path: '0', itemName: 'x', grams: 100, source: 'gemini',
    finalPer100g: { calories: 100, protein: 0, carbs: 0, fat: 0 }, calorieDeltaPer100g: 0, ...p,
  });
  it('counts replacements, refusals and delta buckets', () => {
    const s = summarizeGroundingDecisions([
      [
        dec({ source: 'local_catalog', geminiPer100g: { calories: 100, protein: 0, carbs: 0, fat: 0 }, finalPer100g: { calories: 105, protein: 0, carbs: 0, fat: 0 }, acceptReason: 'agrees_with_model' }),
        dec({ source: 'gemini', needsReview: true, rejectedCatalog: { id: 'r1', name: 'row', per100g: { calories: 300, protein: 0, carbs: 0, fat: 0 }, sourceKey: 's' }, suspectCatalogSkipped: 2 }),
      ],
      null,
    ]);
    assert.equal(s.traces, 1);
    assert.equal(s.items, 2);
    assert.equal(s.replacedByCatalog, 1);
    assert.equal(s.keptModelValues, 1);
    assert.equal(s.needsReview, 1);
    assert.equal(s.suspectCatalogRowsSkipped, 2);
    assert.equal(s.replacementDeltaBuckets['<10%'], 1);
    assert.equal(s.worstRows[0].catalogId, 'r1');
  });
});

import {
  DEFAULT_GROUNDING_THRESHOLDS,
  parseGroundingThresholds,
} from '../aiFoodGrounding';
import { simulateAgreementBand } from '../aiGroundingStats';

describe('grounding thresholds', () => {
  it('defaults reproduce the shipped band; env JSON overrides are clamped; junk falls back', () => {
    assert.deepEqual(parseGroundingThresholds(undefined), DEFAULT_GROUNDING_THRESHOLDS);
    assert.equal(parseGroundingThresholds('{"agreeMin":0.7}').agreeMin, 0.7);
    assert.equal(parseGroundingThresholds('{"agreeMin":0.01}').agreeMin, 0.3);
    assert.equal(parseGroundingThresholds('{"agreeMax":99}').agreeMax, 3);
    assert.deepEqual(parseGroundingThresholds('not json'), DEFAULT_GROUNDING_THRESHOLDS);
    assert.deepEqual(parseGroundingThresholds('{"agreeMin":"x"}'), DEFAULT_GROUNDING_THRESHOLDS);
  });
  it('a wider band accepts a row the default refuses', () => {
    const model = { calories: 100, protein: 5, carbs: 10, fat: 2 };
    const cand = row('a', 'x', 70);
    assert.equal(decideCatalogAcceptance({ queryName: 'x', geminiPer100g: model, candidate: cand, others: [] }).accept, false);
    const wide = { ...DEFAULT_GROUNDING_THRESHOLDS, agreeMin: 0.6 };
    assert.equal(decideCatalogAcceptance({ queryName: 'x', geminiPer100g: model, candidate: cand, others: [], thresholds: wide }).accept, true);
  });
});

describe('simulateAgreementBand', () => {
  const d = (model: number, catalog: number, refused = false): AiGroundingDecisionRecord => ({
    path: '0', itemName: 'x', grams: 100,
    source: refused ? 'gemini' : 'local_catalog',
    geminiPer100g: { calories: model, protein: 0, carbs: 0, fat: 0 },
    finalPer100g: { calories: refused ? model : catalog, protein: 0, carbs: 0, fat: 0 },
    calorieDeltaPer100g: 0,
    ...(refused ? { needsReview: true, rejectedCatalog: { id: 'r', name: 'r', per100g: { calories: catalog, protein: 0, carbs: 0, fat: 0 }, sourceKey: 's' } } : {}),
  });
  it('counts how many comparisons flip under a wider band', () => {
    const sim = simulateAgreementBand([[d(200, 210), d(200, 150, true), d(200, 100, true)]], {
      agreeMin: 0.7, agreeMax: 1.25, agreeAbsKcal: 15,
    });
    assert.equal(sim.comparisons, 3);
    assert.equal(sim.current.agreed, 1);
    assert.equal(sim.candidate.agreed, 2);
    assert.equal(sim.flipped, 1);
  });
});

import { rankCandidates } from '../aiFoodGrounding';
import {
  blockCatalogRow,
  getBlockedCatalogIds,
  listCatalogBlocks,
  unblockCatalogRow,
} from '../catalogGroundingBlocks';

describe('catalog grounding blocks', () => {
  it('a blocked id is never a candidate and is counted', () => {
    const a = { ...row('good', 'אורז בסמטי לבן מבושל', 80), source: 'local' as const };
    const b = { ...row('bad', 'אורז בסמטי לבן מבושל', 81), source: 'local' as const };
    const r = rankCandidates('אורז בסמטי לבן מבושל', [a, b], 'local_catalog', undefined, false, false, false, new Set(['bad']));
    assert.deepEqual(r.ranked.map((x) => x.item.id), ['good']);
    assert.equal(r.blockedSkipped, 1);
  });
  it('without Supabase the set is empty and block actions ask for setup (hot path never throws)', async () => {
    assert.equal((await getBlockedCatalogIds()).size, 0);
    assert.deepEqual((await listCatalogBlocks()).setupRequired, true);
    const res = await blockCatalogRow({ catalogId: 'x', name: 'x', reason: '', blockedBy: 'u' });
    assert.equal(res.ok, false);
    assert.equal((await unblockCatalogRow('x')).ok, false);
  });
});

import { queryMentionsBrand } from '../aiFoodGrounding';

describe('queryMentionsBrand', () => {
  it('matches whole brand words (with one Hebrew prefix) and not substrings of other words', () => {
    assert.equal(queryMentionsBrand('שוקולד עלית', row('a', 'x', 500, { brand: 'עלית' })), true);
    assert.equal(queryMentionsBrand('קוטג׳ של תנובה', row('a', 'x', 90, { brand: 'תנובה' })), true);
    assert.equal(queryMentionsBrand('קוטג׳ בתנובה', row('a', 'x', 90, { brand: 'תנובה' })), true);
    assert.equal(queryMentionsBrand('אומלט עם ירקות', row('a', 'x', 90, { brand: 'אם' })), false);
    assert.equal(queryMentionsBrand('חטיף גולדה', row('a', 'x', 90, { brand: 'גו' })), false);
  });
});

import { modelConsistencyIssuesOf } from '../aiFoodGrounding';

describe('model self-consistency', () => {
  const base = (per100g: LoggedFoodItem['per100g'], macrosCal: number, grams = 200): LoggedFoodItem =>
    ({
      id: 'm', name: 'אורז', unitLabel: '', quantity: 1, grams, per100g,
      macros: { calories: macrosCal, protein: 0, carbs: 0, fat: 0 }, source: 'ai-text',
    }) as LoggedFoodItem;
  it('is empty when per100g x grams matches macros and 4/4/9 holds', () => {
    const p = { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 };
    assert.deepEqual(modelConsistencyIssuesOf(base(p, 260), 200, p), []);
  });
  it('flags macros that disagree with per100g x grams', () => {
    const p = { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 };
    assert.deepEqual(modelConsistencyIssuesOf(base(p, 520), 200, p), ['macros_vs_per100g']);
  });
  it('flags a per100g that breaks the energy rule', () => {
    const p = { calories: 600, protein: 2, carbs: 10, fat: 1 };
    assert.ok(modelConsistencyIssuesOf(base(p, 1200), 200, p).includes('model_energy_mismatch'));
  });
  it('does not flag when the model gave no per100g (it is derived from macros)', () => {
    const p = { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 };
    assert.deepEqual(modelConsistencyIssuesOf(base(undefined, 260), 200, p), []);
  });
});

import { createLimiter } from '../aiFoodGrounding';
import { salvageTruncatedGeminiJson } from '../geminiClient';

describe('grounding request limiter', () => {
  it('never runs more than max tasks at once and finishes them all', async () => {
    const run = createLimiter(3);
    let active = 0;
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
          return i;
        })
      )
    );
    assert.equal(peak, 3);
    assert.deepEqual(results, Array.from({ length: 12 }, (_, i) => i));
  });
});

describe('model answer quality flags and personal-product suspicion', () => {
  const mk = (extra: Partial<LoggedFoodItem> = {}): LoggedFoodItem =>
    ({
      id: 'q', name: 'אורז בסמטי לבן מבושל', unitLabel: '', quantity: 1, grams: 100,
      per100g: { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 },
      macros: { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 }, source: 'ai-text', ...extra,
    }) as LoggedFoodItem;
  it('moves aiQualityFlags to the decision and never leaves them on the item', async () => {
    const res = await groundAndNormalizeAiItemsWithAudit([mk({ aiQualityFlags: ['grams_defaulted'] })]);
    assert.ok(res.decisions[0].modelConsistencyIssues?.includes('grams_defaulted'));
    assert.equal((res.items[0] as LoggedFoodItem).aiQualityFlags, undefined);
  });
  it('flags a matched personal product with impossible macros instead of hiding it', async () => {
    const custom = { ...row('mine', 'אורז בסמטי לבן מבושל', 700, { source: 'custom' }) };
    const res = await groundAndNormalizeAiItemsWithAudit([mk()], [custom]);
    assert.equal(res.decisions[0].source, 'custom_catalog');
    assert.equal(res.decisions[0].matchedCustomSuspect, true);
  });
});

describe('salvageTruncatedGeminiJson', () => {
  it('keeps the complete items of a response cut off mid-item', () => {
    const raw = '{"summary":"x","items":[{"name":"אורז","grams":100,"note":"a } b \\"q\\""},{"name":"עוף","grams":150},{"name":"חצי';
    const out = salvageTruncatedGeminiJson(raw) as { items: Array<{ name: string }>; truncated: boolean };
    assert.equal(out.truncated, true);
    assert.deepEqual(out.items.map((i) => i.name), ['אורז', 'עוף']);
  });
  it('returns null when nothing is complete', () => {
    assert.equal(salvageTruncatedGeminiJson('{"items":[{"name":"אור'), null);
    assert.equal(salvageTruncatedGeminiJson('not json'), null);
  });
});
