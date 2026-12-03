import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyGeminiError } from '../geminiClient';

describe('classifyGeminiError', () => {
  it('trusts the HTTP status over numbers that appear inside the message', () => {
    // 503 whose text happens to contain 403 / 401 / 404 (request id, token counts) must stay a transient error.
    const msg = '[503 Service Unavailable] model overloaded, request id r-4031-a, 14040 tokens';
    assert.equal(classifyGeminiError(msg, false, false, 503), 'overload_503');
    assert.equal(classifyGeminiError(msg, false, false), 'overload_503');
  });
  it('does not read 401/403/404/500 inside longer numbers when there is no status', () => {
    assert.equal(classifyGeminiError('failed after 140300 ms, ref 24010', false, false), 'other');
    assert.equal(classifyGeminiError('upstream error code 15000', false, false), 'other');
  });
  it('still recognises real auth / not-found / quota errors by status and by text', () => {
    assert.equal(classifyGeminiError('forbidden', false, false, 403), 'auth');
    assert.equal(classifyGeminiError('[403 Forbidden] API key not valid', false, false), 'auth');
    assert.equal(classifyGeminiError('models/x is not found for API version', false, false, 404), 'not_found');
    assert.equal(classifyGeminiError('Quota exceeded for metric generate_requests_per_model_per_day', false, false, 429), 'daily_quota');
    assert.equal(classifyGeminiError('Resource exhausted', false, false, 429), 'rate_limit');
    assert.equal(classifyGeminiError('fetch failed', false, false), 'overload_503');
  });
  it('400 is a config error only when the message names the config', () => {
    assert.equal(classifyGeminiError('invalid_argument: thinkingConfig not supported', false, false, 400), 'config_arg');
    assert.equal(classifyGeminiError('bad request', false, false, 400), 'other');
  });
  it('timeout and syntax errors win over everything', () => {
    assert.equal(classifyGeminiError('403', true, false, 403), 'timeout');
    assert.equal(classifyGeminiError('Unexpected token', false, true), 'json_parse');
  });
});
