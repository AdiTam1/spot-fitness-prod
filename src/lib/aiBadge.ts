import type { FoodCatalogItem } from '@/types/nutrition';

/** AI-resolved products: sourced from a reliable page ("AI") or guessed ("השערת AI"). */
export type AiBadgeKind = 'sourced' | 'estimate';

export function aiOriginOf(
  item: Pick<FoodCatalogItem, 'aiOrigin' | 'sourceSiteId'>
): AiBadgeKind | undefined {
  if (item.aiOrigin) return item.aiOrigin;
  if (item.sourceSiteId === 'ai_web') return 'sourced';
  if (item.sourceSiteId === 'ai_estimate') return 'estimate';
  return undefined;
}

export function aiBadgeFor(
  item: Pick<FoodCatalogItem, 'aiOrigin' | 'sourceSiteId'>
): { kind: AiBadgeKind; label: string } | null {
  const kind = aiOriginOf(item);
  if (!kind) return null;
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
