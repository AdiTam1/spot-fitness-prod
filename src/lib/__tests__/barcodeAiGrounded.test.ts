/** callGeminiGrounded against a stubbed fetch: model order, 404 fallthrough, "no_data without searching" is a failure. */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const env = process.env as Record<string, string | undefined>;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete env.BARCODE_AI_MODELS;
});

function gemini(text: string, queries: string[] = [], sources: string[] = []) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { parts: [{ text }] },
          finishReason: 'STOP',
          groundingMetadata: {
            webSearchQueries: queries,
            groundingChunks: sources.map((t) => ({ web: { uri: `https://x/${t}`, title: t } })),
          },
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    }),
    { status: 200 }
  );
}

describe('callGeminiGrounded', () => {
  it('skips a 404 model and a model that says no_data without searching, then uses the next one', async () => {
    env.BARCODE_AI_MODELS = 'gone-model,lazy-model,good-model';
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const model = String(url).match(/models\/([^:]+):/)![1];
      calls.push(model);
      if (model === 'gone-model') return new Response('{}', { status: 404 });
      if (model === 'lazy-model') return gemini('{"no_data": true, "candidates": []}');
      return gemini('{"no_data": false, "candidates": [{"name":"x"}]}', ['q1', 'q2'], ['shufersal.co.il']);
    }) as unknown as typeof fetch;
    const { callGeminiGrounded } = await import('../barcodeAi');
    const r = await callGeminiGrounded('key', 'prompt');
    assert.ok(!('error' in r));
    assert.equal((r as { model: string }).model, 'good-model');
    assert.deepEqual(calls, ['gone-model', 'lazy-model', 'good-model']);
  });

  it('accepts "no_data" when the model really searched', async () => {
    env.BARCODE_AI_MODELS = 'only-model';
    globalThis.fetch = (async () => gemini('{"no_data": true, "candidates": []}', ['q1'], ['a.com'])) as unknown as typeof fetch;
    const { callGeminiGrounded } = await import('../barcodeAi');
    const r = await callGeminiGrounded('key', 'prompt');
    assert.ok(!('error' in r));
  });

  it('reports an error (short cache) when every model skipped the search', async () => {
    env.BARCODE_AI_MODELS = 'm1,m2';
    globalThis.fetch = (async () => gemini('{"no_data": true, "candidates": []}')) as unknown as typeof fetch;
    const { callGeminiGrounded } = await import('../barcodeAi');
    const r = await callGeminiGrounded('key', 'prompt');
    assert.ok('error' in r);
    assert.match((r as { error: string }).error, /no_search/);
  });
});
