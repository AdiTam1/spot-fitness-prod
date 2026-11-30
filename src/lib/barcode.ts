/**
 * Shared barcode helpers (pure, no I/O). Used by the scanner, the search bar,
 * the search API route and the SQL lookup so that every layer agrees on what a
 * "barcode query" is and on which stored forms are the same physical product.
 */

// Bidi / zero-width marks that RTL keyboards and pasted text may inject around digits.
const INVISIBLE_MARKS = /[​-‏‪-‮⁦-⁩﻿]/g;

const MIN_BARCODE_LEN = 6;
const MAX_BARCODE_LEN = 16;

/**
 * Returns the digits-only barcode when the whole input is a barcode
 * (6-16 digits, optionally separated by spaces/hyphens), otherwise null.
 * A name that merely contains digits ("חלב 3%") is NOT a barcode.
 */
export function normalizeBarcodeInput(raw: string | null | undefined): string | null {
  const stripped = String(raw ?? '')
    .replace(INVISIBLE_MARKS, '')
    .replace(/[\s\-]+/g, '');
  if (!/^[0-9]+$/.test(stripped)) return null;
  if (stripped.length < MIN_BARCODE_LEN || stripped.length > MAX_BARCODE_LEN) return null;
  return stripped;
}

export function isBarcodeQuery(raw: string | null | undefined): boolean {
  return normalizeBarcodeInput(raw) !== null;
}

/** Digits without leading zeros: the identity of a GTIN regardless of its padding. */
export function gtinCore(code: string): string {
  const digits = String(code || '').replace(/[^0-9]/g, '');
  return digits.replace(/^0+/, '');
}

/** True when two barcodes are the same GTIN (UPC-A 12 == EAN-13 with a leading 0, etc.). */
export function barcodesEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ca = gtinCore(a);
  const cb = gtinCore(b);
  return ca.length > 0 && ca === cb;
}

const GTIN_LENGTHS = [8, 12, 13, 14] as const;

/** One stable key per physical product: the GTIN without padding, left-padded to 13 (or 14) digits. */
export function canonicalBarcode(code: string): string {
  const core = gtinCore(code);
  if (!core) return '';
  return core.length <= 13 ? core.padStart(13, '0') : core.padStart(14, '0');
}

/** True for the lengths of real product codes (EAN-8, UPC-A, EAN-13, GTIN-14). Shorter/longer digit strings are usually a half-typed barcode. */
export function isGtinLength(code: string): boolean {
  return (GTIN_LENGTHS as readonly number[]).includes(String(code || '').length);
}

/**
 * All stored spellings that denote the same GTIN as `code` (the code itself first).
 * Lets a scanner that reads UPC-A as EAN-13 (or the reverse) still hit the same DB row.
 */
export function gtinCandidates(code: string): string[] {
  const digits = String(code || '').replace(/[^0-9]/g, '');
  if (!digits) return [];
  const out = new Set<string>([digits]);
  const core = gtinCore(digits);
  if (core) {
    for (const len of GTIN_LENGTHS) {
      if (core.length <= len) out.add(core.padStart(len, '0'));
    }
  }
  return Array.from(out);
}

/**
 * Leading digits shared by products of the same manufacturer (GS1 company prefix). The prefix length
 * varies by company, so this is a heuristic for "probably the same maker", never an identity.
 * Returns null for codes too short to carry a manufacturer prefix.
 */
export const MANUFACTURER_PREFIX_LEN = 9;
export function barcodeManufacturerPrefix(code: string): string | null {
  const core = gtinCore(code);
  if (core.length < 8 || core.length > 13) return null;
  return core.padStart(13, '0').slice(0, MANUFACTURER_PREFIX_LEN);
}

/** Number of identical leading digits of two barcodes, compared as 13-digit GTINs. */
export function commonBarcodePrefixLength(a: string, b: string): number {
  const x = gtinCore(a).padStart(13, '0');
  const y = gtinCore(b).padStart(13, '0');
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  return i;
}

/** GS1 check digit validation for GTIN-8/12/13/14. */
export function isValidGtinChecksum(code: string): boolean {
  const digits = String(code || '');
  if (!/^[0-9]+$/.test(digits)) return false;
  if (!(GTIN_LENGTHS as readonly number[]).includes(digits.length)) return false;
  let sum = 0;
  // Walk right-to-left, skipping the check digit; the digit next to it has weight 3.
  for (let i = digits.length - 2, weight = 3; i >= 0; i--, weight = weight === 3 ? 1 : 3) {
    sum += Number(digits[i]) * weight;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[digits.length - 1]);
}
