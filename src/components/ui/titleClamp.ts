import type { CSSProperties } from 'react';

/**
 * Titles are the most important text in a row: show them in full, wrapped onto as many lines as
 * needed (no clamp, no ellipsis, no marquee). `_lines` is kept for call-site compatibility.
 * `overflowWrap: anywhere` also lets very long words / product codes break instead of overflowing.
 */
export const titleClampStyle = (_lines?: number): CSSProperties => ({
  overflowWrap: 'anywhere',
  lineHeight: 1.3,
  minWidth: 0,
});
