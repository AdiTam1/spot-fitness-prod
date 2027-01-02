import { historyTime } from '@/lib/historyTime';
import type { AiScanExplanation, LoggedFoodItem, MealHistoryEntry } from '@/types/nutrition';

/**
 * The AI's free-text explanation of one scan (meal analysis or correction): its summary plus the reason it gave for
 * each item and component (`visualReason`). Stored on the meal history entry of that scan, shown on the meal page.
 * Pure helpers, safe for both client and server.
 */
export const MAX_EXPLANATION_SUMMARY = 300;
export const MAX_EXPLANATION_REASON = 160;
export const MAX_EXPLANATION_REASONS = 15;

function clean(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Builds the explanation from the AI summary and the items' reasons; undefined when there is nothing to show. */
export function buildAiScanExplanation(summary: unknown, items: LoggedFoodItem[] | undefined): AiScanExplanation | undefined {
  const reasons: { name: string; text: string }[] = [];
  const add = (it: LoggedFoodItem | undefined, parent?: string) => {
    if (!it || reasons.length >= MAX_EXPLANATION_REASONS) return;
    const text = clean(it.visualReason, MAX_EXPLANATION_REASON);
    const name = clean(it.name, 60);
    if (text && name) reasons.push({ name: parent ? `${parent} · ${name}` : name, text });
  };
  for (const it of items || []) {
    add(it);
    for (const c of it?.components || []) add(c, clean(it.name, 40));
  }
  const s = clean(summary, MAX_EXPLANATION_SUMMARY);
  if (!s && reasons.length === 0) return undefined;
  return { ...(s ? { summary: s } : {}), ...(reasons.length ? { reasons } : {}) };
}

/** Untrusted stored value -> a safe explanation (or undefined). */
export function sanitizeAiScanExplanation(raw: unknown): AiScanExplanation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { summary?: unknown; reasons?: unknown };
  const reasons = Array.isArray(r.reasons)
    ? (r.reasons as Array<{ name?: unknown; text?: unknown }>)
        .map((x) => ({ name: clean(x?.name, 80), text: clean(x?.text, MAX_EXPLANATION_REASON) }))
        .filter((x) => x.name && x.text)
        .slice(0, MAX_EXPLANATION_REASONS)
    : [];
  const summary = clean(r.summary, MAX_EXPLANATION_SUMMARY);
  if (!summary && reasons.length === 0) return undefined;
  return { ...(summary ? { summary } : {}), ...(reasons.length ? { reasons } : {}) };
}

export interface MealAiExplanationEntry {
  entryId: string;
  jobId?: string;
  timestamp: string;
  timeLabel: string;
  mode: 'photo' | 'text' | 'adjust' | 'clarify';
  explanation: AiScanExplanation;
}

/** The meal's AI scans that have an explanation, oldest first (history is stored newest first). */
export function listMealAiExplanations(history: MealHistoryEntry[] | undefined): MealAiExplanationEntry[] {
  const out: MealAiExplanationEntry[] = [];
  for (const h of Array.isArray(history) ? history : []) {
    const explanation = sanitizeAiScanExplanation(h?.aiDetail?.explanation);
    if (!h?.id || !explanation) continue;
    out.push({
      entryId: h.id,
      ...(h.aiDetail?.jobId ? { jobId: h.aiDetail.jobId } : {}),
      timestamp: h.timestamp,
      timeLabel: historyTime(h),
      mode: h.aiDetail!.mode,
      explanation,
    });
  }
  return out.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
}

/**
 * The AI's per-item reason is kept in the scan's explanation (history), not on the stored item: the item copy was
 * shown nowhere and was repeated in every history snapshot of the meal, i.e. in every /api/data sync.
 */
export function stripItemReasons<T extends { visualReason?: string; components?: T[] }>(items: T[]): T[] {
  return items.map((it) => {
    const { visualReason: _drop, ...rest } = it;
    return (Array.isArray(it.components) && it.components.length > 0
      ? { ...rest, components: stripItemReasons(it.components) }
      : rest) as T;
  });
}
