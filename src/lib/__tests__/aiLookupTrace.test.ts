import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAiLookupTrace } from '../aiLookupTrace';
import { aiKeyForBarcode, aiKeyForText } from '../aiBarcodeStore';
import type { AiResolveResult } from '../barcodeAi';

const key = aiKeyForBarcode('7296073294825')!;
const baseInput = {
  session: { id: 'u1', name: 'דנה', role: 'trainee' as const },
  key,
  startedAt: Date.parse('2026-11-30T10:00:00Z'),
  cachedRows: 0,
  previousLookupStatus: null,
  quota: { allowed: true, remainingMinute: 7, remainingHour: 59, remainingDay: 199 },
  savedIds: [],
  responseStatus: 'found',
};

const found: AiResolveResult = {
  outcome: 'found',
  model: 'gemini-3.8-flash',
  candidates: [
    { name: 'תערובת לעוגה', brand: 'אשבל', category: 'אפייה', per100g: { calories: 382, protein: 1.4, carbs: 85.2, fat: 3.7 }, units: [{ label: '100 גרם', grams: 100 }], confidence: 'sourced', sourceUrls: ['https://www.shufersal.co.il/p'], note: '' },
  ],
  details: {
    mode: 'barcode',
    prompt: 'P'.repeat(1234),
    answerText: '{"candidates":[]}',
    sources: [{ uri: 'https://x', title: 'shufersal.co.il' }],
    searchQueries: ['7296073294825'],
    attempts: [
      { model: 'gemini-3.8-flash', ok: false, httpStatus: 503, durationMs: 1200, errorKind: 'http_503', searchQueries: [] },
      { model: 'gemini-3.6-flash', ok: true, httpStatus: 200, durationMs: 8000, searchQueries: ['7296073294825'], usage: { promptTokenCount: 900, candidatesTokenCount: 300, toolUsePromptTokenCount: 4000 }, finishReason: 'STOP' },
    ],
    usage: { promptTokenCount: 900, candidatesTokenCount: 300, toolUsePromptTokenCount: 4000 },
    finishReason: 'STOP',
    parsedJson: { candidates: [] },
    parsedOk: true,
    rawCandidateCount: 3,
    decisions: [
      { index: 0, name: 'תערובת לעוגה', action: 'kept', confidence: 'sourced', reason: 'מקור אומת' },
      { index: 1, name: 'תערובת שוקולד', action: 'downgraded', confidence: 'estimate', reason: 'הועבר להשערה: אף עמוד שצוטט לא אומת מול תוצאות החיפוש' },
      { index: 2, name: 'מוזר', action: 'dropped', reason: 'אי-התאמה אנרגטית: 120 קק״ל מול 890 לפי 4/4/9' },
    ],
    durationMs: 9500,
  },
};

describe('buildAiLookupTrace', () => {
  it('lists every stage in order, one step per attempt and per candidate decision', () => {
    const { steps, forensics, parsedItems } = buildAiLookupTrace({ ...baseInput, result: found, savedIds: ['ai-7296073294825-1'] });
    const stages = steps.map((s) => s.stage);
    assert.deepEqual(stages, [
      'request', 'cache', 'quota', 'prompt', 'model_call', 'model_call', 'web_search', 'parse',
      'candidate', 'candidate', 'candidate', 'store', 'result',
    ]);
    assert.equal(steps.filter((s) => s.stage === 'model_call').map((s) => s.status).join(','), 'error,ok');
    assert.deepEqual(steps.filter((s) => s.stage === 'candidate').map((s) => s.status), ['ok', 'warn', 'error']);
    assert.match(steps.find((s) => s.stage === 'request')!.summary, /7296073294825/);
    assert.equal(forensics.geminiAttempts?.length, 2);
    assert.equal(forensics.geminiAttempts?.[0].status, 'error');
    assert.equal(forensics.totalPromptChars, 1234);
    assert.equal(forensics.anomalyCount, 2, 'one downgraded + one dropped');
    assert.equal(forensics.hasAnomalies, true);
    assert.equal(forensics.sanityAdjustments?.length, 3);
    assert.equal((forensics.finalResponseSnapshot as { savedIds: string[] }).savedIds[0], 'ai-7296073294825-1');
    assert.equal(parsedItems.length, 1);
    assert.match(parsedItems[0].name, /AI/);
  });

  it('a failed lookup without model details still yields a request/cache/result trace', () => {
    const { steps, forensics } = buildAiLookupTrace({
      ...baseInput,
      key: aiKeyForText('שטוחלה מאיר')!,
      result: { outcome: 'error', candidates: [], reason: 'gemini-3.8-flash:503', details: undefined },
      responseStatus: 'error',
    });
    assert.deepEqual(steps.map((s) => s.stage), ['request', 'cache', 'quota', 'result']);
    assert.equal(steps[steps.length - 1].status, 'error');
    assert.equal(forensics.hasAnomalies, true);
    assert.match(steps[0].summary, /טקסט/);
  });

  it('warns when the model reported no web search at all', () => {
    const noSearch: AiResolveResult = { ...found, details: { ...found.details!, searchQueries: [], sources: [] } };
    const { steps } = buildAiLookupTrace({ ...baseInput, result: noSearch });
    assert.equal(steps.find((s) => s.stage === 'web_search')!.status, 'warn');
  });
});
