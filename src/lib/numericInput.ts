/**
 * Shared helpers for user-friendly numeric text & NumberInput editing.
 *
 * Ensures backspacing/clearing any weight, circumference, food grams, or target
 * input never snaps back to 0 or a default mid-typing, while allowing both
 * '.' and ',' as decimal separators on mobile keyboards.
 */

export function sanitizeDecimalInput(raw: string): string {
  const normalized = String(raw || '')
    .replace(/,/g, '.')
    .replace(/[^\d.]/g, '');
  const firstDot = normalized.indexOf('.');
  if (firstDot === -1) return normalized;
  return (
    normalized.slice(0, firstDot + 1) +
    normalized.slice(firstDot + 1).replace(/\./g, '')
  );
}

export function sanitizeIntegerInput(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

export function parseOptionalDecimal(
  val: number | string | null | undefined
): number | undefined {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : undefined;
  }
  if (typeof val !== 'string') return undefined;
  const clean = val.trim().replace(/,/g, '.');
  if (clean === '' || clean === '.') return undefined;
  const parsed = Number(clean);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isEmptyOrPartialNumericInput(
  val: number | string | null | undefined
): boolean {
  if (val === null || val === undefined || val === '') return true;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim().replace(/,/g, '.');
  return trimmed === '' || trimmed === '.' || trimmed.endsWith('.');
}

export function resolveNumericValue(
  val: number | string | null | undefined,
  fallback: number,
  options?: { min?: number; max?: number; integer?: boolean; roundDecimals?: number }
): number {
  const parsed = parseOptionalDecimal(val);
  const raw = parsed !== undefined ? parsed : fallback;
  let next = options?.integer ? Math.round(raw) : raw;
  if (!options?.integer && options?.roundDecimals !== undefined) {
    const factor = 10 ** options.roundDecimals;
    next = Math.round(next * factor) / factor;
  }
  if (options?.min !== undefined) next = Math.max(options.min, next);
  if (options?.max !== undefined) next = Math.min(options.max, next);
  return next;
}

export function normalizeHhMmTime(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const m = trimmed.match(/^(\d{1,2}):([0-5]\d)(?::\d{2})?$/);
  if (!m) return undefined;
  const hh = Number(m[1]);
  if (!Number.isFinite(hh) || hh < 0 || hh > 23) return undefined;
  return `${String(hh).padStart(2, '0')}:${m[2]}`;
}

/**
 * Whether focusing this element should select its whole content, so a number
 * can be replaced in one go instead of deleting digit by digit.
 * Covers `type="number"` and text inputs with a decimal/numeric `inputMode`
 * (what Mantine's NumberInput renders). Opt out with `data-no-select-on-focus`.
 */
export function shouldSelectOnFocus(el: {
  tagName?: string;
  type?: string;
  readOnly?: boolean;
  disabled?: boolean;
  inputMode?: string;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
} | null | undefined): boolean {
  if (!el || String(el.tagName).toUpperCase() !== 'INPUT') return false;
  if (el.readOnly || el.disabled) return false;
  if (el.hasAttribute?.('data-no-select-on-focus')) return false;
  const type = String(el.type || 'text').toLowerCase();
  if (type === 'number') return true;
  if (type !== 'text') return false;
  const mode = String(el.inputMode || el.getAttribute?.('inputmode') || '').toLowerCase();
  return mode === 'decimal' || mode === 'numeric';
}

/**
 * Caret index for a tap at `tapX` inside a single line of text.
 * `prefixWidths[i]` is the rendered width of the first `i` characters (length = text.length + 1)
 * and `textStartX` the x of the text's left edge. A tap in the left half of a character puts the
 * caret before it, in the right half after it (what a native text field does).
 */
export function caretIndexFromX(prefixWidths: number[], textStartX: number, tapX: number): number {
  const n = prefixWidths.length - 1;
  if (n <= 0) return 0;
  for (let i = 0; i < n; i++) {
    const mid = textStartX + (prefixWidths[i] + prefixWidths[i + 1]) / 2;
    if (tapX < mid) return i;
  }
  return n;
}
