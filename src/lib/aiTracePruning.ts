import type { AiConversationTraceRecord } from '@/types/nutrition';

export const AI_TRACE_HISTORY_CAP = 250;
export const AI_TRACE_CRASHED_CAP = 100;

/**
 * שומר על תקרת התור (250 היסטוריה / 100 קריסות) לפי FIFO:
 * פריטים עם isSaved=true אינם נמחקים, נספרים בתקרה עד רצפת מינימום של 25 רשומות רגילות כדי שהיסטוריה חדשה לא תורעב.
 */
export function pruneQueueInMemory(
  traces: AiConversationTraceRecord[],
  queueType: 'history' | 'crashed'
): AiConversationTraceRecord[] {
  const cap = queueType === 'crashed' ? AI_TRACE_CRASHED_CAP : AI_TRACE_HISTORY_CAP;
  const inQueue = traces
    .filter((t) => t.queueType === queueType)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const others = traces.filter((t) => t.queueType !== queueType);

  const pinned = inQueue.filter((t) => t.isSaved);
  const unpinnedBudget = Math.max(25, cap - pinned.length);
  const unpinned = inQueue.filter((t) => !t.isSaved).slice(0, unpinnedBudget);
  const kept = [...pinned, ...unpinned].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  return [...others, ...kept];
}
