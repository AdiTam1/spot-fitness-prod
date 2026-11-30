import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-aistore-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL']) delete env[k];

type Store = typeof import('../aiBarcodeStore');
let s: Store;
before(async () => {
  s = await import('../aiBarcodeStore');
  KEY = s.aiKeyForBarcode(CODE)!;
  KEY0 = s.aiKeyForBarcode(`0${CODE}`)!;
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => s.resetAiBarcodeStoreForTests());

const cand = (name = 'שטוחלה', kcal = 382) => ({
  name,
  brand: 'מאיר',
  category: 'חטיפים',
  per100g: { calories: kcal, protein: 1.4, carbs: 85.2, fat: 3.7 },
  units: [{ label: 'כף (15 גרם)', grams: 15 }, { label: '100 גרם', grams: 100 }],
  confidence: 'sourced' as const,
  sourceUrls: ['https://www.shufersal.co.il/p'],
  note: '',
});
const CODE = '7296073294825';
let KEY: import('../aiBarcodeStore').AiKey;
let KEY0: import('../aiBarcodeStore').AiKey;

describe('ai barcode store', () => {
  it('saves under a canonical barcode with sequential ids and does not store a duplicate twice', async () => {
    const first = await s.saveAiRows(KEY, [cand('א', 380), cand('ב', 390)]);
    assert.deepEqual(first.map((r) => r.id), ['ai-7296073294825-1', 'ai-7296073294825-2']);
    const again = await s.saveAiRows(KEY0, [cand('א', 380)]);
    assert.equal(again.length, 0);
    assert.equal((await s.listAiRows(KEY)).length, 2);
    assert.equal((await s.listAiRows(KEY0)).length, 2, 'padded spelling hits the same rows');
  });

  it('trust: 3 different users, or one coach/admin; the same user twice counts once', async () => {
    const [row] = await s.saveAiRows(KEY, [cand()]);
    let r = await s.confirmAiBarcodeRow(row.id, { id: 'u1', role: 'trainee' });
    assert.deepEqual([r.trusted, r.confirmations], [false, 1]);
    r = await s.confirmAiBarcodeRow(row.id, { id: 'u1', role: 'trainee' });
    assert.deepEqual([r.trusted, r.confirmations], [false, 1]);
    r = await s.confirmAiBarcodeRow(row.id, { id: 'u2', role: 'trainee' });
    assert.equal(r.trusted, false);
    r = await s.confirmAiBarcodeRow(row.id, { id: 'u3', role: 'trainee' });
    assert.deepEqual([r.trusted, r.newlyTrusted, r.confirmations], [true, true, 3]);
    const [after] = await s.listAiRows(KEY);
    assert.equal(after.trustedBy, 'users:3');
    r = await s.confirmAiBarcodeRow(row.id, { id: 'u4', role: 'trainee' });
    assert.equal(r.newlyTrusted, false, 'already trusted');
  });

  it('a coach or admin makes it trusted at once', async () => {
    const [a, b] = await s.saveAiRows(KEY, [cand('א', 380), cand('ב', 390)]);
    const coach = await s.confirmAiBarcodeRow(a.id, { id: 'c1', role: 'coach' });
    assert.deepEqual([coach.trusted, coach.newlyTrusted], [true, true]);
    const admin = await s.confirmAiBarcodeRow(b.id, { id: 'a1', role: 'admin' });
    assert.equal(admin.trusted, true);
    const rows = await s.listAiRows(KEY);
    assert.equal(rows.find((r) => r.id === a.id)?.trustedBy, 'coach:c1');
  });

  it('confirming an unknown id is reported, not thrown', async () => {
    const r = await s.confirmAiBarcodeRow('ai-nope-1', { id: 'u1', role: 'trainee' });
    assert.equal(r.found, false);
  });

  it('remembers a lookup result: no_data for 14 days, error for 10 minutes, found never', async () => {
    assert.equal(s.isAiLookupFresh(await s.getAiLookup(KEY)), false);
    await s.setAiLookup(KEY, 'no_data');
    const rec = await s.getAiLookup(KEY);
    assert.equal(rec?.status, 'no_data');
    assert.equal(s.isAiLookupFresh(rec), true);
    assert.equal(s.isAiLookupFresh(rec, Date.now() + s.AI_NO_DATA_RETRY_MS + 1000), false);
    await s.setAiLookup(KEY, 'error');
    const err = await s.getAiLookup(KEY);
    assert.equal(err?.attempts, 2);
    assert.equal(s.isAiLookupFresh(err, Date.now() + s.AI_ERROR_RETRY_MS + 1000), false);
    await s.setAiLookup(KEY, 'found');
    assert.equal(s.isAiLookupFresh(await s.getAiLookup(KEY)), false);
  });

  it('maps a row to a catalog item with the AI markers', async () => {
    const [row] = await s.saveAiRows(KEY, [cand()]);
    const item = s.aiRowToCatalogItem(row);
    assert.equal(item.sourceSiteId, 'ai_web');
    assert.equal(item.aiOrigin, 'sourced');
    assert.equal(item.barcode, '7296073294825');
    assert.equal(item.aiTrusted, false);
    const est = s.aiRowToCatalogItem({ ...row, confidence: 'estimate' });
    assert.equal(est.sourceSiteId, 'ai_estimate');
  });
});

describe('text lookups', () => {
  it('builds a key only for real text (3+ chars, not only digits) and normalizes it', () => {
    assert.equal(s.aiKeyForText('ab'), null);
    assert.equal(s.aiKeyForText('12345'), null);
    assert.equal(s.aiKeyForText('   '), null);
    const a = s.aiKeyForText('  שטוחלה  מאיר! ');
    const b = s.aiKeyForText('שטוחלה מאיר');
    assert.ok(a && b);
    assert.equal(a!.lookupKey, b!.lookupKey);
    assert.match(a!.idPrefix, /^q[0-9a-f]{8}$/);
    assert.equal(a!.barcode, null);
  });

  it('stores text candidates separately from barcode ones, without a barcode on the item', async () => {
    const text = s.aiKeyForText('שטוחלה מאיר')!;
    const [row] = await s.saveAiRows(text, [cand('שטוחלה מאיר', 390)]);
    assert.match(row.id, /^ai-q[0-9a-f]{8}-1$/);
    assert.equal(row.barcode, null);
    assert.equal((await s.listAiRows(text)).length, 1);
    assert.equal((await s.listAiRows(KEY)).length, 0, 'barcode lookups do not see text rows');
    const item = s.aiRowToCatalogItem(row);
    assert.equal(item.barcode, undefined);
    // the same trust rules apply
    const r = await s.confirmAiBarcodeRow(row.id, { id: 'c1', role: 'coach' });
    assert.equal(r.trusted, true);
  });

  it('keeps text and barcode lookup logs apart', async () => {
    const text = s.aiKeyForText('שטוחלה מאיר')!;
    await s.setAiLookup(text, 'no_data');
    assert.equal((await s.getAiLookup(KEY)), null);
    assert.equal((await s.getAiLookup(text))?.status, 'no_data');
  });
});
