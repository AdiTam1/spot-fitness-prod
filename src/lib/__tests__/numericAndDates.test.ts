import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isEmptyOrPartialNumericInput,
  normalizeHhMmTime,
  parseOptionalDecimal,
  resolveNumericValue,
  sanitizeDecimalInput,
  sanitizeIntegerInput,
  shouldSelectOnFocus,
  caretIndexFromX,
} from '../numericInput';
import {
  addDaysIso,
  computeAgeFromBirthDate,
  diffDaysIso,
  formatLocalIso,
} from '../dateUtils';

describe('numericInput', () => {
  it('sanitizeDecimalInput accepts comma, strips junk, keeps one dot', () => {
    assert.equal(sanitizeDecimalInput('68,4'), '68.4');
    assert.equal(sanitizeDecimalInput('6a8.4.5'), '68.45');
    assert.equal(sanitizeDecimalInput('..'), '.');
    assert.equal(sanitizeDecimalInput(''), '');
    assert.equal(sanitizeDecimalInput(undefined as unknown as string), '');
  });

  it('sanitizeIntegerInput keeps digits only', () => {
    assert.equal(sanitizeIntegerInput('12a3.4'), '1234');
    assert.equal(sanitizeIntegerInput(''), '');
  });

  it('parseOptionalDecimal handles numbers, strings and invalid input', () => {
    assert.equal(parseOptionalDecimal(5), 5);
    assert.equal(parseOptionalDecimal('7,5'), 7.5);
    assert.equal(parseOptionalDecimal(' 3 '), 3);
    assert.equal(parseOptionalDecimal(''), undefined);
    assert.equal(parseOptionalDecimal('.'), undefined);
    assert.equal(parseOptionalDecimal('abc'), undefined);
    assert.equal(parseOptionalDecimal(NaN), undefined);
    assert.equal(parseOptionalDecimal(null), undefined);
  });

  it('isEmptyOrPartialNumericInput detects mid-typing states', () => {
    for (const v of ['', ' ', '.', '12.', null, undefined]) {
      assert.equal(isEmptyOrPartialNumericInput(v as string), true, String(v));
    }
    for (const v of ['12', '12.5', 0, 7]) {
      assert.equal(isEmptyOrPartialNumericInput(v as string | number), false, String(v));
    }
  });

  it('resolveNumericValue applies fallback, rounding and clamps', () => {
    assert.equal(resolveNumericValue('', 10), 10);
    assert.equal(resolveNumericValue('12,6', 0, { integer: true }), 13);
    assert.equal(resolveNumericValue('500', 0, { max: 250 }), 250);
    assert.equal(resolveNumericValue('-5', 0, { min: 0 }), 0);
  });

  it('normalizeHhMmTime validates and zero-pads', () => {
    assert.equal(normalizeHhMmTime('7:05'), '07:05');
    assert.equal(normalizeHhMmTime('23:59'), '23:59');
    assert.equal(normalizeHhMmTime('08:30:15'), '08:30');
    assert.equal(normalizeHhMmTime(' 9:00 '), '09:00');
    assert.equal(normalizeHhMmTime('24:00'), undefined);
    assert.equal(normalizeHhMmTime('12:60'), undefined);
    assert.equal(normalizeHhMmTime('noon'), undefined);
    assert.equal(normalizeHhMmTime(1230), undefined);
  });
});

describe('dateUtils', () => {
  it('addDaysIso crosses month, year and leap-day boundaries', () => {
    assert.equal(addDaysIso('2026-01-31', 1), '2026-02-01');
    assert.equal(addDaysIso('2026-12-31', 1), '2027-01-01');
    assert.equal(addDaysIso('2028-02-28', 1), '2028-02-29');
    assert.equal(addDaysIso('2027-02-28', 1), '2027-03-01');
    assert.equal(addDaysIso('2026-03-01', -1), '2026-02-28');
    assert.equal(addDaysIso('2026-06-15', 0), '2026-06-15');
  });

  it('addDaysIso rounds fractional and ignores non-finite deltas', () => {
    assert.equal(addDaysIso('2026-06-15', 1.6), '2026-06-17');
    assert.equal(addDaysIso('2026-06-15', NaN), '2026-06-15');
  });

  it('diffDaysIso is signed, DST-safe and zero on invalid input', () => {
    assert.equal(diffDaysIso('2026-03-28', '2026-03-27'), 1);
    assert.equal(diffDaysIso('2026-03-27', '2026-03-28'), -1);
    assert.equal(diffDaysIso('2026-10-26', '2026-10-24'), 2, 'across Israel DST end');
    assert.equal(diffDaysIso('2027-01-01', '2026-01-01'), 365);
    assert.equal(diffDaysIso('garbage', '2026-01-01'), 0);
  });

  it('addDaysIso and diffDaysIso are inverses', () => {
    for (const d of [-400, -31, -1, 0, 1, 45, 1000]) {
      assert.equal(diffDaysIso(addDaysIso('2026-05-10', d), '2026-05-10'), d);
    }
  });

  it('formatLocalIso formats UTC date parts with zero padding', () => {
    assert.equal(formatLocalIso(new Date(Date.UTC(2026, 0, 5, 12))), '2026-01-05');
  });

  it('computeAgeFromBirthDate falls back sanely', () => {
    assert.equal(computeAgeFromBirthDate(undefined, 33.4), 33);
    assert.equal(computeAgeFromBirthDate('bad', undefined), 28);
    assert.equal(computeAgeFromBirthDate('1990-01-01', 99), computeAgeFromBirthDate('1990-01-01'));
    const age = computeAgeFromBirthDate('1990-01-01');
    assert.ok(age >= 35 && age <= 40, `age ${age}`);
    assert.equal(computeAgeFromBirthDate('2020-01-01', 30), 30, 'implausible age (<10) uses fallback');
  });
});

describe('shouldSelectOnFocus', () => {
  const input = (o: Record<string, unknown>) => ({ tagName: 'INPUT', type: 'text', ...o });
  it('selects numeric/decimal inputs and type=number', () => {
    assert.equal(shouldSelectOnFocus(input({ inputMode: 'decimal' })), true);
    assert.equal(shouldSelectOnFocus(input({ inputMode: 'numeric' })), true);
    assert.equal(shouldSelectOnFocus(input({ type: 'number' })), true);
  });
  it('skips free text, tel, email, readonly, disabled, opt-out and non-inputs', () => {
    assert.equal(shouldSelectOnFocus(input({})), false);
    assert.equal(shouldSelectOnFocus(input({ inputMode: 'tel' })), false);
    assert.equal(shouldSelectOnFocus(input({ inputMode: 'decimal', readOnly: true })), false);
    assert.equal(shouldSelectOnFocus(input({ inputMode: 'decimal', disabled: true })), false);
    assert.equal(shouldSelectOnFocus(input({ inputMode: 'decimal', hasAttribute: () => true })), false);
    assert.equal(shouldSelectOnFocus({ tagName: 'TEXTAREA', inputMode: 'decimal' }), false);
    assert.equal(shouldSelectOnFocus(null), false);
  });
});

describe('caretIndexFromX', () => {
  // "350": every digit 10px wide, text starts at x=100
  const widths = [0, 10, 20, 30];
  it('places the caret by the half of the character that was tapped', () => {
    assert.equal(caretIndexFromX(widths, 100, 90), 0);
    assert.equal(caretIndexFromX(widths, 100, 104), 0);
    assert.equal(caretIndexFromX(widths, 100, 106), 1);
    assert.equal(caretIndexFromX(widths, 100, 116), 2);
    assert.equal(caretIndexFromX(widths, 100, 126), 3);
    assert.equal(caretIndexFromX(widths, 100, 400), 3);
  });
  it('handles empty text', () => {
    assert.equal(caretIndexFromX([0], 0, 50), 0);
  });
});
