/** Client-safe helpers for the admin list cards (search term cleanup + paging). */
export const ADMIN_PAGE_SIZE = 10;

/**
 * A search term that is safe to put inside a PostgREST `or(...)` filter: the characters that carry meaning there
 * (`, ( ) " \`) and the LIKE wildcards are removed, whitespace is collapsed, length is capped. Empty -> undefined.
 */
export function cleanSearchTerm(raw: unknown, max = 60): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw
    .replace(/[,()"'\\%_*:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
  return t.length >= 1 ? t : undefined;
}

export const pageCount = (total: number, size = ADMIN_PAGE_SIZE): number => Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, size)));
