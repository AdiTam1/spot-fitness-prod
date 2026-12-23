import { GenerationConfig, GoogleGenerativeAI } from '@google/generative-ai';
import { recordAiUsage } from '@/lib/aiUsageLog';
import type {
  AiGeminiAttemptRecord,
  AiGeminiUsageMetadata,
} from '@/types/nutrition';

/**
 * מודלים פעילים ב-Free Tier של Google AI Studio (נובמבר 2026) מדור 3.x עם רשת ביטחון יציבה של דור 2.5:
 * - gemini-3.8-flash: דגם ה-Vision המדויק ביותר לזיהוי תמונות ומדידות (עם thinkingLevel: 'low' למהירות גבוהה)
 * - gemini-3.6-flash: דגם Flash רב-תכליתי בחינם
 * - gemini-3.5-flash-lite / gemini-3.1-flash-lite: דגמי Lite מהירים עם מכסת Free Tier גבוהה
 * - gemini-2.5-flash / gemini-2.5-flash-lite: אשכול יציב ונפרד בעומסים כבדים ב-3.x (503/429)
 */
export const GEMINI_VISION_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
] as const;

export const GEMINI_TEXT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
] as const;

export type GeminiContentPart =
  | { text: string }
  | { inlineData: { data: string; mimeType: string } };

export function cleanGeminiKey(raw?: string): string {
  return (raw || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/[\r\n]+/g, '')
    .trim();
}

export function safeParseGeminiJson(rawText: string): Record<string, unknown> {
  const cleaned = rawText
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  const slice = start !== -1 && end > start ? cleaned.slice(start, end + 1) : cleaned;
  return JSON.parse(slice) as Record<string, unknown>;
}

/**
 * A response cut off at the token limit is invalid JSON as a whole, but its `items` array usually holds complete
 * objects before the cut. Returns `{ items: [...complete ones], truncated: true }`, or null if none is complete.
 */
export function salvageTruncatedGeminiJson(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText.replace(/```json\s*/gi, '').replace(/```\s*/g, '');
  const key = cleaned.indexOf('"items"');
  if (key === -1) return null;
  const arrStart = cleaned.indexOf('[', key);
  if (arrStart === -1) return null;
  const items: unknown[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;
  for (let i = arrStart + 1; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && objStart !== -1) {
        try {
          items.push(JSON.parse(cleaned.slice(objStart, i + 1)));
        } catch {
          return items.length > 0 ? { items, truncated: true } : null;
        }
        objStart = -1;
      }
    } else if (ch === ']' && depth === 0) {
      break;
    }
  }
  return items.length > 0 ? { items, truncated: true } : null;
}

export interface GeminiAttemptMeta {
  isRetry?: boolean;
  reasonLabel?: string;
}

export interface CallGeminiOptions {
  perAttemptTimeoutMs?: number;
  fallbackAttemptTimeoutMs?: number;
  totalBudgetMs?: number;
  onAttemptModel?: (
    modelName: string,
    attemptIdx: number,
    meta?: GeminiAttemptMeta
  ) => Promise<void> | void;
  shouldCancel?: () => Promise<boolean> | boolean;
  /** Module name for the AI-cost dashboard; defaults to the route the call happens in. */
  usageModule?: string;
  /**
   * Output ceiling (generationConfig.maxOutputTokens). Omitted = the model's default. A model that refuses the value
   * falls through to the plain config attempt, like any other unsupported config.
   */
  maxOutputTokens?: number;
}

export type GeminiErrorKind =
  | 'auth'
  | 'not_found'
  | 'config_arg'
  | 'daily_quota'
  | 'rate_limit'
  | 'overload_503'
  | 'timeout'
  | 'json_parse'
  | 'other';

interface ModelCooldownEntry {
  until: number;
  reason: string;
}

const globalForGeminiHealth = globalThis as typeof globalThis & {
  __spotGeminiCooldowns?: Map<string, ModelCooldownEntry>;
};

function getModelCooldownMap(): Map<string, ModelCooldownEntry> {
  if (!globalForGeminiHealth.__spotGeminiCooldowns) {
    globalForGeminiHealth.__spotGeminiCooldowns = new Map();
  }
  return globalForGeminiHealth.__spotGeminiCooldowns;
}

/**
 * Maps an SDK/network error to a kind. The HTTP status carried by the SDK error is authoritative; the message text
 * is only a fallback and matches status numbers as whole numbers (`\b403\b`), never as a substring of ids or
 * token counts. A wrong `auth` result is expensive: it aborts the whole model chain.
 */
export function classifyGeminiError(
  rawMsg: string,
  wasAborted: boolean,
  isSyntaxError: boolean,
  httpStatus?: number
): GeminiErrorKind {
  if (wasAborted) return 'timeout';
  if (isSyntaxError) return 'json_parse';
  const low = rawMsg.toLowerCase();
  const num = (n: number) => new RegExp(`\\b${n}\\b`).test(low);
  const status = typeof httpStatus === 'number' && httpStatus >= 100 ? httpStatus : undefined;

  const dailyHint =
    low.includes('perday') ||
    low.includes('per_day') ||
    low.includes('daily') ||
    low.includes('requestsperday');
  const configHint =
    low.includes('responsemimetype') ||
    low.includes('thinkingconfig') ||
    low.includes('generationconfig') ||
    low.includes('max_output_tokens') ||
    low.includes('maxoutputtokens') ||
    low.includes('invalid_argument');

  if (status !== undefined) {
    if (status === 401 || status === 403) return 'auth';
    if (status === 404) return 'not_found';
    if (status === 429) return dailyHint ? 'daily_quota' : 'rate_limit';
    if (status >= 500) return 'overload_503';
    if (status === 400) return configHint ? 'config_arg' : 'other';
  }

  if (
    num(401) ||
    num(403) ||
    low.includes('api_key_invalid') ||
    low.includes('api key not valid') ||
    low.includes('permission_denied')
  ) {
    return 'auth';
  }
  if (
    num(404) ||
    (low.includes('not found') && low.includes('model')) ||
    low.includes('is not supported for generatecontent')
  ) {
    return 'not_found';
  }
  if (num(400) && configHint) {
    return 'config_arg';
  }
  if ((num(429) || low.includes('resource_exhausted') || low.includes('quota')) && dailyHint) {
    return 'daily_quota';
  }
  if (
    num(429) ||
    low.includes('resource_exhausted') ||
    low.includes('rate limit') ||
    low.includes('too many requests') ||
    low.includes('quota')
  ) {
    return 'rate_limit';
  }
  if (
    num(503) ||
    low.includes('service unavailable') ||
    low.includes('high demand') ||
    low.includes('overloaded') ||
    low.includes('unavailable') ||
    num(500) ||
    num(502) ||
    num(504) ||
    low.includes('fetch failed') ||
    low.includes('econnreset') ||
    low.includes('etimedout') ||
    low.includes('network')
  ) {
    return 'overload_503';
  }
  return 'other';
}

function compactModelErrorTag(kind: GeminiErrorKind, rawMsg: string): string {
  switch (kind) {
    case 'auth':
      return '401/403 Auth';
    case 'not_found':
      return '404 NotFound';
    case 'daily_quota':
      return '429 DailyQuota';
    case 'rate_limit':
      return '429 RateLimit';
    case 'overload_503':
      return /high demand|503|unavailable|overloaded/i.test(rawMsg)
        ? '503 HighDemand'
        : '5xx/Net';
    case 'timeout':
      return rawMsg;
    case 'json_parse':
      return 'BadJSON';
    case 'config_arg':
      return '400 Config';
    default:
      return rawMsg.slice(0, 60);
  }
}

function orderModelsByHealth(models: readonly string[]): string[] {
  const map = getModelCooldownMap();
  const now = Date.now();
  const healthy: string[] = [];
  const cooled: Array<{ model: string; until: number; idx: number }> = [];

  models.forEach((m, idx) => {
    const entry = map.get(m);
    if (!entry || entry.until <= now) {
      if (entry) map.delete(m);
      healthy.push(m);
    } else {
      cooled.push({ model: m, until: entry.until, idx });
    }
  });

  cooled.sort((a, b) => a.until - b.until || a.idx - b.idx);
  return [...healthy, ...cooled.map((c) => c.model)];
}

function recordModelCooldown(modelName: string, kind: GeminiErrorKind): void {
  const map = getModelCooldownMap();
  const now = Date.now();
  if (kind === 'not_found') {
    map.set(modelName, { until: now + 10 * 60_000, reason: kind });
  } else if (kind === 'daily_quota') {
    map.set(modelName, { until: now + 4 * 60_000, reason: kind });
  } else if (kind === 'rate_limit') {
    map.set(modelName, { until: now + 30_000, reason: kind });
  } else if (kind === 'overload_503' || kind === 'timeout') {
    map.set(modelName, { until: now + 45_000, reason: kind });
  }
}

async function cancelAwareSleep(
  ms: number,
  shouldCancel?: () => Promise<boolean> | boolean
): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (shouldCancel && (await shouldCancel())) return true;
    const chunk = Math.min(250, Math.max(0, end - Date.now()));
    if (chunk > 0) {
      await new Promise((r) => setTimeout(r, chunk));
    }
  }
  return Boolean(shouldCancel && (await shouldCancel()));
}

function describeGenerationConfig(cfg?: Record<string, unknown>): string {
  if (!cfg) return 'plain-text';
  const parts: string[] = [];
  if (cfg.responseMimeType) parts.push('json');
  if (cfg.thinkingConfig) parts.push('thinking:low');
  return parts.join('+') || 'default';
}

function extractUsageMetadata(response: unknown): AiGeminiUsageMetadata | undefined {
  const usage = (response as { usageMetadata?: Record<string, unknown> } | undefined)?.usageMetadata;
  if (!usage || typeof usage !== 'object') return undefined;
  const out: AiGeminiUsageMetadata = {};
  if (typeof usage.promptTokenCount === 'number') out.promptTokenCount = usage.promptTokenCount;
  if (typeof usage.candidatesTokenCount === 'number') {
    out.candidatesTokenCount = usage.candidatesTokenCount;
  }
  if (typeof usage.totalTokenCount === 'number') out.totalTokenCount = usage.totalTokenCount;
  if (typeof usage.thoughtsTokenCount === 'number') {
    out.thoughtsTokenCount = usage.thoughtsTokenCount;
  }
  if (typeof usage.cachedContentTokenCount === 'number') {
    out.cachedContentTokenCount = usage.cachedContentTokenCount;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * קריאה חסינה למודלי Gemini ב-Free Tier:
 * 1. מיון דינמי לפי בריאות (מדלג מיידית על מודל שסובל כרגע מ-503/429 לתחילת התור, אך שומר אותו לגיבוי אחרון).
 * 2. ניסיון חוזר מהיר עם Jitter על אותו מודל בשגיאות עומס רגעיות של Google (כגון 503 High Demand) אם ענה מהר.
 * 3. מעבר מדורג לכל שאר המודלים — כולל גיבוי לדור 2.5 יציב — עם Timeout קצוב שמספיק לכל השרשרת.
 */
export async function callGeminiJson(
  apiKey: string,
  contents: string | GeminiContentPart[],
  models: readonly string[] = GEMINI_VISION_MODELS,
  options?: CallGeminiOptions
): Promise<{
  parsed: Record<string, unknown> | null;
  modelName?: string;
  errorMsg?: string;
  cancelled?: boolean;
  rawText?: string;
  finishReason?: string;
  safetyRatings?: unknown[];
  usageMetadata?: AiGeminiUsageMetadata;
  attempts?: AiGeminiAttemptRecord[];
}> {
  const genAI = new GoogleGenerativeAI(apiKey);
  const errors: string[] = [];
  const attempts: AiGeminiAttemptRecord[] = [];
  const primaryTimeoutMs = options?.perAttemptTimeoutMs ?? 28_000;
  const fallbackTimeoutMs = options?.fallbackAttemptTimeoutMs ?? 23_500;
  const totalBudgetMs = options?.totalBudgetMs ?? 120_000;
  const startedAt = Date.now();
  const orderedModels = orderModelsByHealth(models);
  const cooldownMap = getModelCooldownMap();

  for (let mIdx = 0; mIdx < orderedModels.length; mIdx++) {
    const modelName = orderedModels[mIdx];
    if (options?.shouldCancel && (await options.shouldCancel())) {
      return {
        parsed: null,
        cancelled: true,
        errorMsg: 'הפענוח בוטל ע"י המשתמש',
        attempts,
      };
    }
    const elapsedTotal = Date.now() - startedAt;
    if (elapsedTotal >= totalBudgetMs) {
      errors.push('BudgetExceeded');
      break;
    }

    const baseTimeout = mIdx === 0 ? primaryTimeoutMs : fallbackTimeoutMs;
    const isModelCooled = Boolean(cooldownMap.get(modelName));

    // עבור דגמי 3.8 נגדיר thinkingLevel: 'low' כברירת מחדל (מקצר זמני תגובה מדקות לשניות)
    // Every Gemini 3.x model gets the low thinking level (latency); an unsupported config falls back (config_arg).
    const outCap = options?.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {};
    const configAttempts: (Record<string, unknown> | undefined)[] = /gemini-3\./.test(modelName)
      ? [
          {
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingLevel: 'low' },
            ...outCap,
          },
          { responseMimeType: 'application/json', ...outCap },
          // A model that refuses the output ceiling keeps JSON mode instead of dropping to plain text.
          ...(options?.maxOutputTokens ? [{ responseMimeType: 'application/json' }] : []),
          undefined,
        ]
      : [
          { responseMimeType: 'application/json', ...outCap },
          ...(options?.maxOutputTokens ? [{ responseMimeType: 'application/json' }] : []),
          undefined,
        ];

    let transientRetriesUsed = 0;
    const maxTransientRetries =
      !isModelCooled && totalBudgetMs - (Date.now() - startedAt) >= 16_000 ? 1 : 0;

    let attemptIdx = 0;
    let totalTriesForModel = 0;
    let lastTransientNotified = 0;
    let lastModelErrTag = '';
    let jsonRetryUsed = false;

    while (attemptIdx < configAttempts.length) {
      if (Date.now() - startedAt >= totalBudgetMs) {
        errors.push(`${modelName}: BudgetExceeded`);
        break;
      }

      if (
        (attemptIdx === 0 && totalTriesForModel === 0) ||
        (transientRetriesUsed > 0 && lastTransientNotified < transientRetriesUsed)
      ) {
        if (transientRetriesUsed > 0) {
          lastTransientNotified = transientRetriesUsed;
        }
        if (options?.onAttemptModel) {
          const meta: GeminiAttemptMeta | undefined =
            transientRetriesUsed > 0
              ? { isRetry: true, reasonLabel: lastModelErrTag }
              : undefined;
          await Promise.resolve(
            options.onAttemptModel(modelName, attemptIdx, meta)
          ).catch(() => {});
        }
      }

      const cfg = configAttempts[attemptIdx];
      const configMode = describeGenerationConfig(cfg);
      const remainingBudget = Math.max(4_000, totalBudgetMs - (Date.now() - startedAt));
      const attemptTimeout = Math.min(baseTimeout, remainingBudget);
      const controller = new AbortController();
      const callStarted = Date.now();
      const timeoutHandle = setTimeout(() => {
        controller.abort(new Error(`Gemini timeout (${attemptTimeout}ms)`));
      }, attemptTimeout);
      let capturedRawText: string | undefined;
      let capturedFinishReason: string | undefined;

      try {
        totalTriesForModel += 1;
        const model = genAI.getGenerativeModel({
          model: modelName,
          ...(cfg ? { generationConfig: cfg as unknown as GenerationConfig } : {}),
        });
        const result = await model.generateContent(contents, {
          timeout: attemptTimeout,
          signal: controller.signal,
        });
        clearTimeout(timeoutHandle);
        capturedRawText = result.response.text();
        const cand0 = (result.response as unknown as {
          candidates?: Array<{ finishReason?: string; safetyRatings?: unknown[] }>;
        })?.candidates?.[0];
        const finishReason = cand0?.finishReason ? String(cand0.finishReason) : undefined;
        capturedFinishReason = finishReason;
        const safetyRatings = Array.isArray(cand0?.safetyRatings)
          ? cand0.safetyRatings
          : undefined;
        const usageMetadata = extractUsageMetadata(result.response);
        let parsed: Record<string, unknown>;
        let salvaged = false;
        try {
          parsed = safeParseGeminiJson(capturedRawText);
        } catch (parseErr) {
          // Cut off at the token limit: keep the complete items instead of discarding the whole (paid) answer.
          // Some models (reported for Gemini 2.5) end a cut answer with NO finishReason: unparsable text that does not
          // end like JSON is treated as cut too. The salvage only ever keeps complete items.
          const looksCut = !finishReason && !/[}\]]\s*(?:```)?\s*$/.test(capturedRawText.trim());
          const partial = finishReason === 'MAX_TOKENS' || looksCut ? salvageTruncatedGeminiJson(capturedRawText) : null;
          if (!partial) throw parseErr;
          parsed = partial;
          salvaged = true;
        }
        cooldownMap.delete(modelName);
        attempts.push({
          model: modelName,
          attemptIdx,
          configMode,
          durationMs: Date.now() - callStarted,
          status: 'ok',
          finishReason,
          usageMetadata,
        });
        recordAiUsage({
          module: options?.usageModule,
          kind: 'generate',
          model: modelName,
          ok: true,
          durationMs: Date.now() - callStarted,
          inputTokens: usageMetadata?.promptTokenCount,
          outputTokens: usageMetadata?.candidatesTokenCount,
          thinkingTokens: usageMetadata?.thoughtsTokenCount,
          detail: {
            attemptIdx,
            configMode,
            finishReason,
            responseChars: capturedRawText.length,
            totalTokens: usageMetadata?.totalTokenCount,
            cachedTokens: usageMetadata?.cachedContentTokenCount,
            ...(salvaged ? { salvagedTruncated: true } : {}),
          },
        });
        return {
          parsed,
          modelName,
          rawText: capturedRawText,
          finishReason,
          safetyRatings,
          usageMetadata,
          attempts,
        };
      } catch (err) {
        clearTimeout(timeoutHandle);
        const callDuration = Date.now() - callStarted;
        const rawMsg = err instanceof Error ? err.message : 'Gemini call failed';
        const isSyntaxError = err instanceof SyntaxError;
        const normalizedMsg = controller.signal.aborted
          ? `Timeout(${Math.round(attemptTimeout / 1000)}s)`
          : rawMsg;
        const rawStatus = (err as { status?: unknown } | null)?.status;
        const kind = classifyGeminiError(
          normalizedMsg,
          controller.signal.aborted,
          isSyntaxError,
          typeof rawStatus === 'number' ? rawStatus : undefined
        );
        lastModelErrTag = compactModelErrorTag(kind, normalizedMsg);
        attempts.push({
          model: modelName,
          attemptIdx,
          configMode,
          durationMs: callDuration,
          status: controller.signal.aborted ? 'aborted' : 'error',
          errorKind: kind,
          errorMessage: normalizedMsg.slice(0, 400),
          ...(capturedRawText ? { rawSnippet: capturedRawText.slice(0, 4000) } : {}),
        });
        recordAiUsage({
          module: options?.usageModule,
          kind: 'generate',
          model: modelName,
          ok: false,
          errorKind: kind,
          durationMs: callDuration,
          detail: { attemptIdx, configMode, errorMessage: normalizedMsg.slice(0, 200) },
        });

        if (kind === 'auth') {
          errors.push(`${modelName}: ${lastModelErrTag}`);
          console.warn(`Gemini auth error (${modelName}):`, normalizedMsg);
          return {
            parsed: null,
            errorMsg: errors.join(' | '),
            attempts,
          };
        }

        // אם תצורת thinkingConfig/responseMimeType אינה נתמכת בדגם -> נסה תצורה פשוטה יותר מיד
        if (kind === 'config_arg' && attemptIdx < configAttempts.length - 1) {
          attemptIdx += 1;
          continue;
        }

        // Malformed JSON: retry the SAME config once (dropping JSON mode would make it worse). A response cut off
        // at the token limit is not retried: the same call would be cut off again, the next model gets a turn.
        if (kind === 'json_parse' && !jsonRetryUsed && capturedFinishReason !== 'MAX_TOKENS') {
          jsonRetryUsed = true;
          continue;
        }

        // בעומס רגעי (503 High Demand / רשת / הגבלת דקה קצרה) כשהתשובה נכשלה מהר -> חכה רגע ונסה שוב את אותו מודל!
        const isFastTransient =
          (kind === 'overload_503' || kind === 'rate_limit') &&
          callDuration < 15_000 &&
          transientRetriesUsed < maxTransientRetries &&
          totalBudgetMs - (Date.now() - startedAt) >= 24_000;

        if (isFastTransient) {
          transientRetriesUsed += 1;
          const backoffMs =
            kind === 'rate_limit'
              ? 1300 + Math.floor(Math.random() * 600)
              : 900 + Math.floor(Math.random() * 600);
          console.warn(
            `Gemini transient ${lastModelErrTag} on ${modelName} (${callDuration}ms) — retrying same model in ${backoffMs}ms`
          );
          const cancelledDuringSleep = await cancelAwareSleep(
            backoffMs,
            options?.shouldCancel
          );
          if (cancelledDuringSleep) {
            return {
              parsed: null,
              cancelled: true,
              errorMsg: 'הפענוח בוטל ע"י המשתמש',
              attempts,
            };
          }
          continue;
        }

        recordModelCooldown(modelName, kind);
        const triesLabel = totalTriesForModel > 1 ? `(x${totalTriesForModel})` : '';
        errors.push(`${modelName}${triesLabel}: ${lastModelErrTag}`);
        console.warn(`Gemini API error (${modelName}${triesLabel}):`, normalizedMsg);
        break;
      }
    }
  }

  return {
    parsed: null,
    errorMsg:
      errors.length > 0 ? errors.join(' | ') : 'מודל Gemini לא החזיר תוצאה',
    attempts,
  };
}
