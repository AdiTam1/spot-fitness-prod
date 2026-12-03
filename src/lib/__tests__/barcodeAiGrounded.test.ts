/** callGeminiGrounded against a stubbed fetch: model order, 404 fallthrough, "no_data without searching" is a failure. */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const env = process.env as Record<string, string | undefined>;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete env.BARCODE_AI_MODELS;
  delete env.BARCODE_AI_URL_CONTEXT;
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

  it('sends url_context with search (opt-in) and treats retrieved pages as sources', async () => {
    env.BARCODE_AI_MODELS = 'only-model';
    env.BARCODE_AI_URL_CONTEXT = '1';
    let tools: unknown;
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      tools = JSON.parse(init.body).tools;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: '{"no_data": false, "candidates": [{"name":"x"}]}' }] },
              finishReason: 'STOP',
              urlContextMetadata: {
                urlMetadata: [
                  { retrievedUrl: 'https://compee.co.il/p/1', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
                  { retrievedUrl: 'https://blocked.example/x', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_ERROR' },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    const { callGeminiGrounded, urlMatchesGrounding } = await import('../barcodeAi');
    const r = await callGeminiGrounded('key', 'prompt');
    assert.ok(!('error' in r));
    assert.deepEqual(tools, [{ google_search: {} }, { url_context: {} }]);
    const sources = (r as { sources: Array<{ uri: string; title: string }> }).sources;
    assert.ok(urlMatchesGrounding('https://www.compee.co.il/p/7296073294825', sources));
    assert.ok(!urlMatchesGrounding('https://blocked.example/x', sources), 'failed retrievals are not evidence');
    assert.deepEqual((r as { attempts: Array<{ urlsRetrieved?: string[] }> }).attempts[0].urlsRetrieved, ['https://compee.co.il/p/1']);
  });

  it('a no_data answer with only retrieved pages is accepted (the model did read something)', async () => {
    env.BARCODE_AI_MODELS = 'only-model';
    env.BARCODE_AI_URL_CONTEXT = '1';
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: '{"no_data": true, "candidates": []}' }] },
              urlContextMetadata: { urlMetadata: [{ retrievedUrl: 'https://a.com/x', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' }] },
            },
          ],
        }),
        { status: 200 }
      )) as unknown as typeof fetch;
    const { callGeminiGrounded } = await import('../barcodeAi');
    assert.ok(!('error' in (await callGeminiGrounded('key', 'prompt'))));
  });

  it('retries the same model without url_context after an HTTP 400, and is off unless opted in', async () => {
    env.BARCODE_AI_MODELS = 'only-model';
    env.BARCODE_AI_URL_CONTEXT = '1';
    const seen: unknown[] = [];
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      const tools = JSON.parse(init.body).tools as Array<Record<string, unknown>>;
      seen.push(tools.map((t) => Object.keys(t)[0]));
      if (tools.some((t) => 'url_context' in t)) return new Response('{}', { status: 400 });
      return gemini('{"no_data": false, "candidates": [{"name":"x"}]}', ['q'], ['a.com']);
    }) as unknown as typeof fetch;
    const { callGeminiGrounded } = await import('../barcodeAi');
    const r = await callGeminiGrounded('key', 'prompt');
    assert.ok(!('error' in r));
    assert.deepEqual(seen, [['google_search', 'url_context'], ['google_search']]);

    seen.length = 0;
    delete env.BARCODE_AI_URL_CONTEXT;
    await callGeminiGrounded('key', 'prompt');
    assert.deepEqual(seen, [['google_search']]);
  });

  it('gemini-3 models: medium first, low after a failed attempt', async () => {
    env.BARCODE_AI_MODELS = 'gemini-3.6-flash,gemini-3.8-flash';
    const levels: unknown[] = [];
    globalThis.fetch = (async (url: string, init: { body: string }) => {
      levels.push(JSON.parse(init.body).generationConfig.thinkingConfig);
      if (String(url).includes('3.6')) return new Response('{}', { status: 503 });
      return gemini('{"no_data": false, "candidates": [{"name":"x"}]}', ['q'], ['a.com']);
    }) as unknown as typeof fetch;
    const { callGeminiGrounded } = await import('../barcodeAi');
    await callGeminiGrounded('key', 'prompt');
    assert.deepEqual(levels, [{ thinkingLevel: 'medium' }, { thinkingLevel: 'low' }]);
  });
});
