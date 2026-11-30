import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  barcodeManufacturerPrefix,
  barcodesEqual,
  commonBarcodePrefixLength,
  gtinCandidates,
  gtinCore,
  isBarcodeQuery,
  isGtinLength,
  isValidGtinChecksum,
  normalizeBarcodeInput,
} from '../barcode';

describe('normalizeBarcodeInput', () => {
  it('accepts plain digits of 6-16 characters', () => {
    assert.equal(normalizeBarcodeInput('7290000066318'), '7290000066318');
    assert.equal(normalizeBarcodeInput('123456'), '123456');
    assert.equal(normalizeBarcodeInput('1234567890123456'), '1234567890123456');
  });

  it('strips spaces, hyphens and bidi marks', () => {
    assert.equal(normalizeBarcodeInput(' 729 0000-066318 '), '7290000066318');
    assert.equal(normalizeBarcodeInput('‏7290000066318‎'), '7290000066318');
  });

  it('rejects names, short and long numbers', () => {
    assert.equal(normalizeBarcodeInput('חלב 3%'), null);
    assert.equal(normalizeBarcodeInput('12345'), null);
    assert.equal(normalizeBarcodeInput('12345678901234567'), null);
    assert.equal(normalizeBarcodeInput('7290000066318a'), null);
    assert.equal(normalizeBarcodeInput(''), null);
    assert.equal(normalizeBarcodeInput(null), null);
  });

  it('isBarcodeQuery mirrors normalizeBarcodeInput', () => {
    assert.equal(isBarcodeQuery('7290000066318'), true);
    assert.equal(isBarcodeQuery('קוטג'), false);
  });
});

describe('gtin equivalence', () => {
  it('treats UPC-A and zero-padded EAN-13 as the same product', () => {
    assert.equal(barcodesEqual('012345678905', '0012345678905'), true);
    assert.equal(barcodesEqual('0012345678905', '12345678905'), true);
    assert.equal(barcodesEqual('012345678905', '012345678912'), false);
    assert.equal(barcodesEqual('', '012345678905'), false);
    assert.equal(barcodesEqual('0000000', '0000000'), false);
  });

  it('gtinCore drops only leading zeros', () => {
    assert.equal(gtinCore('0012345678905'), '12345678905');
    assert.equal(gtinCore('7290000066318'), '7290000066318');
  });

  it('gtinCandidates returns the code first plus padded equivalents', () => {
    const c = gtinCandidates('012345678905');
    assert.equal(c[0], '012345678905');
    assert.ok(c.includes('0012345678905'));
    assert.ok(c.includes('00012345678905'));
    assert.equal(new Set(c).size, c.length);
    // A 13-digit code without leading zeros has no shorter equivalents.
    assert.deepEqual(gtinCandidates('7290000066318'), ['7290000066318', '07290000066318']);
    assert.deepEqual(gtinCandidates(''), []);
  });
});

describe('isGtinLength', () => {
  it('is true only for EAN-8 / UPC-A / EAN-13 / GTIN-14 lengths', () => {
    for (const len of [8, 12, 13, 14]) assert.equal(isGtinLength('1'.repeat(len)), true);
    for (const len of [6, 7, 9, 10, 11, 15, 16]) assert.equal(isGtinLength('1'.repeat(len)), false);
  });
});

describe('isValidGtinChecksum', () => {
  it('validates real EAN-13 / UPC-A / EAN-8 codes', () => {
    assert.equal(isValidGtinChecksum('4006381333931'), true); // EAN-13
    assert.equal(isValidGtinChecksum('036000291452'), true); // UPC-A
    assert.equal(isValidGtinChecksum('96385074'), true); // EAN-8
  });

  it('rejects a wrong check digit, odd lengths and non-digits', () => {
    assert.equal(isValidGtinChecksum('4006381333932'), false);
    assert.equal(isValidGtinChecksum('400638133393'), false);
    assert.equal(isValidGtinChecksum('abc'), false);
    assert.equal(isValidGtinChecksum(''), false);
  });
});

describe('manufacturer prefix', () => {
  it('uses the first 9 digits of the 13-digit form', () => {
    assert.equal(barcodeManufacturerPrefix('7290017928395'), '729001792');
    assert.equal(barcodeManufacturerPrefix('07290017928395'), '729001792');
    assert.equal(barcodeManufacturerPrefix('123456'), null);
  });

  it('counts the shared leading digits', () => {
    assert.equal(commonBarcodePrefixLength('7290017928395', '7290017928098'), 10);
    assert.equal(commonBarcodePrefixLength('7290017928395', '7290000066318'), 5);
    assert.equal(commonBarcodePrefixLength('7290017928395', '7290017928395'), 13);
  });
});
