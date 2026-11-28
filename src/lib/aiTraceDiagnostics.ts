import type {
  AiGeminiAttemptRecord,
  AiGroundingDecisionRecord,
  AiSentPromptPartSummary,
  AiTraceForensics,
  AiTraceStepItem,
  LoggedFoodItem,
  PhotoAngleKind,
} from '@/types/nutrition';
import type { GeminiContentPart } from '@/lib/geminiClient';

const MAX_PROMPT_PART_CHARS = 16_000;
const MAX_RAW_TEXT_CHARS = 28_000;
const MAX_FORENSICS_JSON_BYTES = 145_000;

export interface PromptImageTraceContext {
  hash: string;
  angle: PhotoAngleKind;
  angleLabel: string;
  mimeType: string;
  base64Length: number;
}

export interface LabeledGeminiPart {
  part: GeminiContentPart;
  kind?: AiSentPromptPartSummary['kind'];
  label?: string;
}

function inferPromptPartKindAndLabel(
  text: string,
  idx: number
): { kind: AiSentPromptPartSummary['kind']; label: string } {
  if (idx === 0) {
    return { kind: 'system', label: 'הנחיית מערכת (System Prompt)' };
  }
  const head = text.slice(0, 140);
  if (head.includes('רשימת המאכלים והפירוט שכתב המתאמן')) {
    return { kind: 'user_text', label: 'טקסט ארוחה מהמשתמש' };
  }
  if (head.includes('פרמטרי דיוק שנבחרו')) {
    return { kind: 'context', label: 'פרמטרי דיוק ותגיות (Chips/כלי הגשה)' };
  }
  if (head.includes('מוצרים אישיים מוגדרים')) {
    return { kind: 'custom_catalog', label: 'מוצרים אישיים שהוזרקו לפרומפט' };
  }
  if (head.includes('הקשר רציף והיסטוריית הארוחה') || head.includes('היסטוריית השליחות')) {
    return { kind: 'timeline', label: 'היסטוריית ארוחה קודמת (Timeline)' };
  }
  if (head.includes('תמונה קודמת מהארוחה')) {
    return { kind: 'image_label', label: 'כותרת תמונה קודמת להשוואה' };
  }
  if (head.startsWith('תמונה ') || head.startsWith('תמונה מהארוחה ')) {
    return { kind: 'image_label', label: 'תיאור תמונה שנשלח למודל' };
  }
  if (head.includes('פרופיל המתאמן') || head.includes('יעדים יומיים')) {
    return { kind: 'profile', label: 'פרופיל ויעדי מתאמן' };
  }
  return { kind: 'other', label: `חלק טקסט #${idx + 1}` };
}

/**
 * מתעד את כל חלקי הפרומפט שנשלחו בפועל ל-Gemini בצורה מלאה וקריאה,
 * תוך החלפת מחרוזות Base64 כבדות של תמונות/שמע במטא-דאטה מדויק (כך שהטקסט נשמר ב-100% בלי ניפוח DB).
 */
export function summarizeGeminiPromptParts(
  inputParts: (GeminiContentPart | LabeledGeminiPart)[],
  images: PromptImageTraceContext[] = []
): { sentPromptParts: AiSentPromptPartSummary[]; totalPromptChars: number } {
  const sentPromptParts: AiSentPromptPartSummary[] = [];
  let totalPromptChars = 0;
  let imageCursor = 0;

  inputParts.forEach((rawEntry, index) => {
    const isWrapped =
      typeof rawEntry === 'object' &&
      rawEntry !== null &&
      'part' in rawEntry;
    const part = isWrapped ? rawEntry.part : rawEntry;

    if ('text' in part) {
      const fullText = String(part.text || '');
      totalPromptChars += fullText.length;
      const inferred = inferPromptPartKindAndLabel(fullText, index);
      const kind = (isWrapped && rawEntry.kind) || inferred.kind;
      const label = (isWrapped && rawEntry.label) || inferred.label;
      const truncated = fullText.length > MAX_PROMPT_PART_CHARS;
      sentPromptParts.push({
        index,
        kind,
        label,
        charCount: fullText.length,
        text: truncated ? `${fullText.slice(0, MAX_PROMPT_PART_CHARS)}\n...[קוצר]` : fullText,
        ...(truncated ? { truncated: true } : {}),
      });
      return;
    }

    if ('inlineData' in part && part.inlineData) {
      const mimeType = String(part.inlineData.mimeType || 'application/octet-stream');
      const approxKb = Math.max(1, Math.round((part.inlineData.data.length * 0.75) / 1024));
      if (mimeType.startsWith('audio/')) {
        sentPromptParts.push({
          index,
          kind: 'audio',
          label: `הקלטת שמע (${mimeType}, ~${approxKb}KB)`,
          charCount: 0,
          audioMeta: { mimeType, kb: approxKb },
        });
      } else {
        const matchedImg = images[imageCursor];
        imageCursor += 1;
        sentPromptParts.push({
          index,
          kind: 'image',
          label: matchedImg
            ? `תמונה #${imageCursor}: ${matchedImg.angleLabel}`
            : `תמונה מצורפת (${mimeType}, ~${approxKb}KB)`,
          charCount: 0,
          imageMeta: {
            mimeType,
            kb: approxKb,
            ...(matchedImg
              ? {
                  hash: matchedImg.hash,
                  angle: matchedImg.angle,
                  angleLabel: matchedImg.angleLabel,
                }
              : {}),
          },
        });
      }
    }
  });

  return { sentPromptParts, totalPromptChars };
}

export function compactLoggedItemsForTrace(items?: LoggedFoodItem[]): LoggedFoodItem[] | undefined {
  if (!Array.isArray(items)) return undefined;
  return items.map((it) => ({
    ...it,
    ...(Array.isArray(it.components)
      ? { components: compactLoggedItemsForTrace(it.components) }
      : {}),
  }));
}

/**
 * מגביל את גודל ה-payload הנשמר ב-jsonb של Supabase כך שלעולם לא יחרוג מתקציב בטוח,
 * תוך שמירה עדיפה על קלט משתמש, החלטות Grounding, שלבים, פרומפטים ותשובה גולמית.
 */
export function capTraceForensicsPayload(input: AiTraceForensics): AiTraceForensics {
  const out: AiTraceForensics = { ...input };

  if (out.rawMappedItems) {
    out.rawMappedItems = compactLoggedItemsForTrace(out.rawMappedItems);
  }
  if (typeof out.rawGeminiResponseText === 'string' && out.rawGeminiResponseText.length > MAX_RAW_TEXT_CHARS) {
    out.rawGeminiResponseText = `${out.rawGeminiResponseText.slice(0, MAX_RAW_TEXT_CHARS)}\n...[קוצר מעל 28KB]`;
    out.rawGeminiResponseTruncated = true;
  }

  const measureBytes = () => Buffer.byteLength(JSON.stringify(out), 'utf8');
  if (measureBytes() <= MAX_FORENSICS_JSON_BYTES) return out;

  // שלב 1: קצר פרומפט מערכת ארוך אם חרגנו (הוראות קבועות, שומרים תמיד טקסט משתמש + קונטקסט)
  if (Array.isArray(out.sentPromptParts)) {
    out.sentPromptParts = out.sentPromptParts.map((p) => {
      if (p.kind === 'system' && p.text && p.text.length > 4000) {
        return {
          ...p,
          text: `${p.text.slice(0, 4000)}\n...[הוראות המערכת המלאות קוצרו לשמירת תקציב ה-Trace]`,
          truncated: true,
        };
      }
      return p;
    });
  }
  if (measureBytes() <= MAX_FORENSICS_JSON_BYTES) return out;

  // שלב 2: הסר שכפול של rawMappedItems אם כבר קיימים rawGeminiParsedJson + groundingDecisions
  delete out.rawMappedItems;
  if (measureBytes() <= MAX_FORENSICS_JSON_BYTES) return out;

  // שלב 3: קצר את הטקסט הגולמי וה-JSON הגולמי בהדרגה
  if (typeof out.rawGeminiResponseText === 'string' && out.rawGeminiResponseText.length > 8000) {
    out.rawGeminiResponseText = `${out.rawGeminiResponseText.slice(0, 8000)}\n...[קוצר]`;
    out.rawGeminiResponseTruncated = true;
  }
  if (measureBytes() > MAX_FORENSICS_JSON_BYTES) {
    out.rawGeminiParsedJson = { truncated: true, note: 'ה-JSON הגולמי הושמט עקב חריגת גודל — מוצג ב-rawGeminiResponseText' };
  }

  return out;
}

export function buildGeminiAttemptTraceStep(
  attempts: AiGeminiAttemptRecord[] | undefined,
  winningModel?: string,
  errorMsg?: string
): {
  summary: string;
  status: AiTraceStepItem['status'];
  details: unknown;
} {
  const list = attempts || [];
  const totalMs = list.reduce((s, a) => s + (a.durationMs || 0), 0);
  if (winningModel) {
    const retries = Math.max(0, list.length - 1);
    const okAttempt = list[list.length - 1];
    const tokenNote = okAttempt?.usageMetadata?.totalTokenCount
      ? ` · ${okAttempt.usageMetadata.totalTokenCount} tokens`
      : '';
    return {
      status: retries > 0 ? 'warn' : 'ok',
      summary: `${winningModel} ענה בהצלחה (${totalMs}ms${retries > 0 ? ` אחרי ${retries} ניסיונות` : ''}${tokenNote})`,
      details: { winningModel, attempts: list },
    };
  }
  return {
    status: 'error',
    summary: `כל ניסיונות Gemini נכשלו (${list.length} ניסיונות · ${totalMs}ms): ${errorMsg || 'לא התקבלה תשובה'}`,
    details: { errorMsg, attempts: list },
  };
}

export function buildGroundingTraceSteps(
  decisions: AiGroundingDecisionRecord[],
  sanityAdjustments: string[]
): AiTraceStepItem[] {
  const steps: AiTraceStepItem[] = [];
  const nowIso = new Date().toISOString();

  if (decisions.length > 0) {
    const overridden = decisions.filter(
      (d) =>
        d.source === 'custom_catalog' ||
        d.source === 'local_catalog' ||
        d.source === 'sql_lexical' ||
        d.source === 'sql_semantic_rrf'
    );
    const anomalous = decisions.filter((d) => d.isAnomalousDrift);
    steps.push({
      stage: 'grounding',
      status: anomalous.length > 0 ? 'warn' : 'info',
      timestamp: nowIso,
      summary:
        overridden.length > 0
          ? `Catalog Grounding: ${overridden.length}/${decisions.length} פריטים ננעלו לקטלוג${
              anomalous.length > 0 ? ` (${anomalous.length} עם פער קלורי חריג!)` : ''
            }`
          : `Catalog Grounding: כל ${decisions.length} הפריטים שמרו על הערכת Gemini המקורית`,
      details: decisions,
    });
  }

  if (sanityAdjustments.length > 0) {
    steps.push({
      stage: 'sanity_guard',
      status: 'warn',
      timestamp: nowIso,
      summary: `בלימת שפיות פעלה על ${sanityAdjustments.length} פריטים (מים/משקה אפס קלוריות)`,
      details: sanityAdjustments,
    });
  }

  return steps;
}
