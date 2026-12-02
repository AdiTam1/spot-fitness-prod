import type { FoodCatalogItem } from '@/types/nutrition';

/** AI-resolved products: sourced from a reliable page ("AI") or guessed ("השערת AI"). */
export type AiBadgeKind = 'sourced' | 'estimate' | 'invalid';

export function aiOriginOf(
  item: Pick<FoodCatalogItem, 'aiOrigin' | 'sourceSiteId'>
): AiBadgeKind | undefined {
  if (item.aiOrigin) return item.aiOrigin;
  if (item.sourceSiteId === 'ai_web') return 'sourced';
  if (item.sourceSiteId === 'ai_estimate') return 'estimate';
  return undefined;
}

export function aiBadgeFor(
  item: Pick<FoodCatalogItem, 'aiOrigin' | 'sourceSiteId' | 'aiReview'>
): { kind: AiBadgeKind; label: string } | null {
  if ((item as Pick<FoodCatalogItem, 'aiReview'>).aiReview === 'flagged') {
    return { kind: 'invalid', label: 'ערכים לא תקינים' };
  }
  const kind = aiOriginOf(item);
  if (!kind || kind === 'invalid') return null;
  return { kind, label: kind === 'sourced' ? 'AI' : 'השערת AI' };
}

/** Host of a cited page, for a short "source: shufersal.co.il" line. */
export function sourceHost(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}
