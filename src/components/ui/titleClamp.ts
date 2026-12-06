import type { CSSProperties } from 'react';

/**
 * Titles are the most important text in a row: wrap them onto up to `lines` lines instead of a
 * one-line "…" (the standard pattern in list UIs). Pair it with a `title` attribute for the full text.
 * `overflowWrap: anywhere` also lets very long words / product codes break instead of overflowing.
 */
export const titleClampStyle = (lines: number): CSSProperties => ({
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: lines,
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  lineHeight: 1.3,
  minWidth: 0,
});
