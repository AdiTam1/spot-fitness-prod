import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { estimateAiCostUsd, estimateTokensFromChars } from '../aiPricing';

const base = {
  kind: 'generate',
  inputTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  toolTokens: 0,
  searchQueries: 0,
  groundedCalls: 0,
};

describe('estimateAiCostUsd', () => {
  afterEach(() => {
    delete process.env.AI_PRICING_JSON;
  });

  it('prices input and output tokens per million; thinking counts as output, tool tokens as input', () => {
    const c = estimateAiCostUsd({
      ...base,
      model: 'gemini-2.5-flash',
      inputTokens: 1_000_000,
      toolTokens: 1_000_000,
      outputTokens: 500_000,
      thinkingTokens: 500_000,
    });
    // in: 2M * 0.30 = 0.60 ; out: 1M * 2.50 = 2.50
    assert.ok(Math.abs(c.tokensUsd - 3.1) < 1e-9, String(c.tokensUsd));
    assert.equal(c.assumedPrice, false);
  });

  it('bills web search per query on Gemini 3 and per grounded prompt on 2.5', () => {
    const g3 = estimateAiCostUsd({ ...base, kind: 'grounded', model: 'gemini-3.8-flash', searchQueries: 3, groundedCalls: 1 });
    assert.ok(Math.abs(g3.searchUsd - 0.042) < 1e-9);
    const g25 = estimateAiCostUsd({ ...base, kind: 'grounded', model: 'gemini-2.5-flash', searchQueries: 3, groundedCalls: 1 });
    assert.ok(Math.abs(g25.searchUsd - 0.035) < 1e-9);
  });

  it('flags models without a verified price and falls back to a default rule', () => {
    const unknown = estimateAiCostUsd({ ...base, model: 'gemini-9-ultra', inputTokens: 1_000_000 });
    assert.equal(unknown.assumedPrice, true);
    assert.ok(unknown.totalUsd > 0);
  });

  it('prices embeddings by input tokens only', () => {
    const c = estimateAiCostUsd({ ...base, kind: 'embed', model: 'gemini-embedding-001', inputTokens: 2_000_000, outputTokens: 999 });
    assert.ok(Math.abs(c.totalUsd - 0.3) < 1e-6, String(c.totalUsd));
  });

  it('AI_PRICING_JSON overrides a model, and a broken value is ignored', () => {
    process.env.AI_PRICING_JSON = JSON.stringify({ 'gemini-2.5-flash': { in: 1, out: 10 }, _searchPerPromptUsd: 0.1 });
    const c = estimateAiCostUsd({ ...base, model: 'gemini-2.5-flash', inputTokens: 1_000_000, outputTokens: 1_000_000, groundedCalls: 2 });
    assert.ok(Math.abs(c.tokensUsd - 11) < 1e-9);
    assert.ok(Math.abs(c.searchUsd - 0.2) < 1e-9);
    assert.equal(c.assumedPrice, false);
    process.env.AI_PRICING_JSON = '{not json';
    assert.ok(estimateAiCostUsd({ ...base, model: 'gemini-2.5-flash', inputTokens: 1_000_000 }).totalUsd > 0);
  });

  it('estimateTokensFromChars is at least 1', () => {
    assert.equal(estimateTokensFromChars(0), 1);
    assert.equal(estimateTokensFromChars(100), 40);
  });
});
