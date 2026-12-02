import { waitUntil } from '@vercel/functions';
import type { AiKey } from '@/lib/aiBarcodeStore';
import { getBarcodeAiModels, type AiResolveResult } from '@/lib/barcodeAi';
import { recordAiConversationTrace } from '@/lib/aiTracing';
import type {
  AiGeminiAttemptRecord,
  AiTraceForensics,
  AiTraceStepItem,
  LoggedFoodItem,
  UserRole,
} from '@/types/nutrition';

/**
 * Full step-by-step trace of one web-grounded product lookup (barcode or text), written to the same
 * AI conversation trace store as meal analysis, so it shows up in the admin AI center with the prompt,
 * the model attempts, the web searches it ran, the sources, the raw answer and what we decided about
 * every candidate (kept / downgraded to a guess / dropped, with the reason).
 */

export interface AiLookupTraceInput {
  requestId?: string;
  session: { id: string; name?: string; role: UserRole };
  key: AiKey;
  startedAt: number;
  result: AiResolveResult;
  /** Candidates already stored for this key before the model was asked (always 0 when we got here). */
  cachedRows: number;
  previousLookupStatus?: string | null;
  quota?: {
    allowed: boolean;
    remainingMinute?: number;
    remainingHour?: number;
    remainingDay?: number;
  };
  savedIds: string[];
  /** Name/brand/size we already knew for this barcode (no nutrition values), when any. */
  identity?: { name: string; brand?: string | null; sizeText?: string | null; sources?: string[] } | null;
  /** The status returned to the client. */
  responseStatus: string;
}

function traceId(): string {
  return `ailookup-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function buildAiLookupTrace(input: AiLookupTraceInput) {
  const { key, result } = input;
  const d = result.details;
  const stamp = (offsetMs = 0) => new Date(input.startedAt + offsetMs).toISOString();
  const steps: AiTraceStepItem[] = [];

  steps.push({
    stage: 'request',
    status: 'info',
    timestamp: stamp(),
    summary:
      key.kind === 'barcode'
        ? `זיהוי מוצר לפי ברקוד ${key.barcode}`
        : `זיהוי מוצר לפי טקסט "${key.queryKey}"`,
    details: { kind: key.kind, barcode: key.barcode, queryKey: key.queryKey, lookupKey: key.lookupKey, requestId: input.requestId, role: input.session.role },
  });
  if (input.identity) {
    steps.push({
      stage: 'identity',
      status: 'info',
      timestamp: stamp(),
      summary: `הברקוד מוכר לנו בשם בלבד: "${input.identity.name}" (ללא ערכים תזונתיים), החיפוש באינטרנט לפי שם + ברקוד`,
      details: { ...input.identity },
    });
  }
  steps.push({
    stage: 'cache',
    status: 'info',
    timestamp: stamp(),
    summary: input.cachedRows > 0 ? `נמצאו ${input.cachedRows} תוצאות שמורות` : 'אין תשובת AI שמורה לשאילתה הזו, פונים למודל',
    details: { cachedRows: input.cachedRows, previousLookupStatus: input.previousLookupStatus ?? null },
  });
  if (input.quota) {
    steps.push({
      stage: 'quota',
      status: input.quota.allowed ? 'ok' : 'warn',
      timestamp: stamp(),
      summary: input.quota.allowed ? 'מכסת זיהוי AI: נצרכה קריאה' : 'מכסת זיהוי AI הושגה',
      details: input.quota,
    });
  }

  if (d) {
    steps.push({
      stage: 'prompt',
      status: 'info',
      timestamp: stamp(),
      summary: `פרומפט (${d.prompt.length} תווים) נשלח למודל עם חיפוש Google`,
      details: { mode: d.mode, chars: d.prompt.length, modelsInOrder: getBarcodeAiModels() },
    });

    let offset = 0;
    d.attempts.forEach((a, i) => {
      offset += a.durationMs;
      steps.push({
        stage: 'model_call',
        status: a.ok ? 'ok' : 'error',
        timestamp: stamp(offset),
        summary: `ניסיון ${i + 1}: ${a.model} — ${a.ok ? 'תשובה התקבלה' : `נכשל (${a.errorKind || 'שגיאה'})`} · ${(a.durationMs / 1000).toFixed(1)} שנ׳`,
        details: {
          model: a.model,
          httpStatus: a.httpStatus,
          durationMs: a.durationMs,
          finishReason: a.finishReason,
          errorKind: a.errorKind,
          usage: a.usage,
          webSearchQueries: a.searchQueries,
        },
      });
    });

    if (d.searchQueries.length > 0 || d.sources.length > 0) {
      steps.push({
        stage: 'web_search',
        status: 'info',
        timestamp: stamp(offset),
        summary: `המודל הריץ ${d.searchQueries.length} חיפושים ברשת והתבסס על ${d.sources.length} מקורות`,
        details: {
          queries: d.searchQueries,
          sources: d.sources,
          pagesRead: d.attempts.flatMap((a) => a.urlsRetrieved ?? []),
          urlContextSent: d.attempts.some((a) => a.urlContext),
        },
      });
    } else if (d.attempts.some((a) => a.ok)) {
      steps.push({
        stage: 'web_search',
        status: 'warn',
        timestamp: stamp(offset),
        summary: 'לא דווח על חיפוש ברשת או על מקורות: ייתכן שהמודל ענה מהזיכרון, או שחיפש בשלב החשיבה (בדגמי 3.x המטא־דאטה לעיתים חסרה גם אז). לא ניתן לאמת',
      });
    }

    if (d.answerText !== undefined) {
      steps.push({
        stage: 'parse',
        status: d.parsedOk ? 'ok' : 'error',
        timestamp: stamp(offset),
        summary: d.parsedOk
          ? d.modelNoData
            ? 'המודל החזיר "אין נתונים"'
            : `התשובה נותחה: ${d.rawCandidateCount} מועמדים`
          : 'לא הצלחנו לנתח JSON מתשובת המודל',
        details: { parsedOk: d.parsedOk, modelNoData: d.modelNoData, rawCandidateCount: d.rawCandidateCount, answerChars: d.answerText.length, truncated: d.answerTruncated },
      });
    }

    for (const dec of d.decisions) {
      steps.push({
        stage: 'candidate',
        status: dec.action === 'kept' ? 'ok' : dec.action === 'downgraded' || dec.action === 'flagged' ? 'warn' : 'error',
        timestamp: stamp(offset),
        summary: `${dec.name || `מועמד ${dec.index + 1}`}: ${
          dec.action === 'kept'
            ? dec.confidence === 'sourced'
              ? 'נשמר כ"AI" (ממקור שאומת)'
              : 'נשמר כ"השערת AI"'
            : dec.action === 'downgraded'
            ? 'הועבר להשערת AI'
            : 'נפסל'
        }${dec.reason ? ` — ${dec.reason}` : ''}`,
        details: dec,
      });
    }
  }

  if (input.savedIds.length > 0) {
    steps.push({ stage: 'store', status: 'ok', timestamp: stamp(Date.now() - input.startedAt), summary: `נשמרו ${input.savedIds.length} מוצרים לכל המשתמשים (ממתינים לאישור)`, details: { ids: input.savedIds } });
  }
  const outcomeText: Record<string, string> = {
    found: 'נמצאו מוצרים',
    no_data: 'אין נתונים אמינים',
    error: 'הזיהוי נכשל',
    disabled: 'הזיהוי כבוי',
  };
  steps.push({
    stage: 'result',
    status: result.outcome === 'found' ? 'ok' : result.outcome === 'error' ? 'error' : 'warn',
    timestamp: stamp(Date.now() - input.startedAt),
    summary: `תוצאה: ${outcomeText[result.outcome] || result.outcome} (${input.responseStatus})${result.reason ? ` — ${result.reason}` : ''}`,
    details: { outcome: result.outcome, responseStatus: input.responseStatus, reason: result.reason },
  });

  const attempts: AiGeminiAttemptRecord[] = (d?.attempts ?? []).map((a, i) => ({
    model: a.model,
    attemptIdx: i,
    configMode: 'google_search',
    durationMs: a.durationMs,
    status: a.ok ? 'ok' : 'error',
    errorKind: a.errorKind,
    errorMessage: a.httpStatus ? `HTTP ${a.httpStatus}` : undefined,
    finishReason: a.finishReason,
    usageMetadata: a.usage
      ? {
          promptTokenCount: a.usage.promptTokenCount,
          candidatesTokenCount: a.usage.candidatesTokenCount,
          totalTokenCount: a.usage.totalTokenCount,
          thoughtsTokenCount: a.usage.thoughtsTokenCount,
        }
      : undefined,
  }));

  const anomalies = (d?.decisions ?? []).filter((x) => x.action !== 'kept').length + (result.outcome === 'error' ? 1 : 0);
  const forensics: AiTraceForensics = {
    totalPromptChars: d?.prompt.length,
    sentPromptParts: d
      ? [
          {
            index: 0,
            kind: 'system' as const,
            label: 'פרומפט למודל (עם חיפוש Google)',
            charCount: d.prompt.length,
            text: d.prompt,
          },
        ]
      : undefined,
    requestInputs: {
      kind: key.kind,
      barcode: key.barcode,
      queryKey: key.queryKey,
      lookupKey: key.lookupKey,
      requestId: input.requestId,
      userId: input.session.id,
      cachedRows: input.cachedRows,
      previousLookupStatus: input.previousLookupStatus ?? null,
      knownIdentity: input.identity ? input.identity.name : null,
    },
    geminiAttempts: attempts,
    finishReason: d?.finishReason,
    usageMetadata: d?.usage
      ? {
          promptTokenCount: d.usage.promptTokenCount,
          candidatesTokenCount: d.usage.candidatesTokenCount,
          totalTokenCount: d.usage.totalTokenCount,
          thoughtsTokenCount: d.usage.thoughtsTokenCount,
        }
      : undefined,
    rawGeminiResponseText: d?.answerText,
    rawGeminiResponseTruncated: d?.answerTruncated,
    rawGeminiParsedJson: d?.parsedJson,
    sanityAdjustments: (d?.decisions ?? []).map(
      (x) => `${x.name || `#${x.index + 1}`}: ${x.action}${x.reason ? ` — ${x.reason}` : ''}`
    ),
    finalResponseSnapshot: {
      outcome: result.outcome,
      responseStatus: input.responseStatus,
      reason: result.reason,
      model: result.model,
      searchQueries: d?.searchQueries,
      sources: d?.sources,
      toolUsePromptTokens: d?.usage?.toolUsePromptTokenCount,
      items: result.candidates.map((c) => ({
        name: c.name,
        brand: c.brand,
        confidence: c.confidence,
        per100g: c.per100g,
        units: c.units,
        sourceUrls: c.sourceUrls,
        note: c.note,
      })),
      savedIds: input.savedIds,
    },
    anomalyCount: anomalies,
    hasAnomalies: anomalies > 0,
  };

  const parsedItems: LoggedFoodItem[] = result.candidates.map((c, i) => ({
    id: `trace-cand-${i + 1}`,
    name: `${c.name}${c.brand ? ` (${c.brand})` : ''} · ${c.confidence === 'sourced' ? 'AI' : 'השערת AI'}`,
    unitLabel: '100 גרם',
    quantity: 1,
    grams: 100,
    per100g: c.per100g,
    macros: c.per100g,
    source: 'ai-text',
    visualReason: c.note || undefined,
    aiEngine: result.model,
    isAiFallback: c.confidence === 'estimate',
  }));

  return { steps, forensics, parsedItems, attempts };
}

/** Fire-and-forget: a failing trace write must never affect the lookup. */
export function scheduleAiLookupTrace(input: AiLookupTraceInput): void {
  const task = (async () => {
    const { steps, forensics, parsedItems } = buildAiLookupTrace(input);
    const d = input.result.details;
    await recordAiConversationTrace({
      id: traceId(),
      userId: input.session.id,
      userName: input.session.name || 'משתמש',
      userRole: input.session.role,
      mode: input.key.kind === 'barcode' ? 'barcode-ai' : 'text-ai',
      queueType: input.result.outcome === 'error' ? 'crashed' : 'history',
      crashStage: input.result.outcome === 'error' ? 'vision_api' : undefined,
      errorCode: input.result.outcome === 'error' ? 'AI_LOOKUP_FAILED' : null,
      errorMessage: input.result.outcome === 'error' ? input.result.reason || null : null,
      durationMs: Date.now() - input.startedAt,
      model: input.result.model,
      // The trace LIST selects promptText for every row: keep it one line; the full prompt is in the detail.
      promptText:
        input.key.kind === 'barcode' ? `ברקוד ${input.key.barcode}` : `טקסט "${input.key.queryKey}"`,
      parsedItems,
      stepsTimeline: steps,
      rawResponseSummary: d?.answerText?.slice(0, 1500),
      forensics,
    });
  })().catch(() => undefined);
  try {
    waitUntil(task);
  } catch {
    void task;
  }
}
