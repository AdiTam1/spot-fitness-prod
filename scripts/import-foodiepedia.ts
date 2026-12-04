/**
 * Imports .data/foodiepedia/items.jsonl into Supabase (food_catalog_items + food_catalog_details).
 * Needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in the environment (run it where those secrets already live,
 * e.g. the Hetzner worker, or export them in your shell — never commit them).
 *
 *   npm run import:foodiepedia                 # dry run: counts only, writes nothing
 *   npm run import:foodiepedia -- --apply
 *   npm run import:foodiepedia -- --file=path/to/items.jsonl --apply
 *
 * Also loads rejected.jsonl into the admin review queue (dashboard -> סקרייפרים -> אישור מוצרים שנדחו).
 * Apply migrations 20261203_food_catalog_details.sql and 20261204_catalog_review_queue.sql first.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  importFoodiepediaLines,
  parseFoodiepediaJsonl,
  parseFoodiepediaPartialJsonl,
  parseFoodiepediaRejectedJsonl,
  partialToIdentity,
  importPartialDetails,
  withoutImportedIds,
  rejectedToQueueRow,
} from '../src/lib/scrapers/foodiepediaImport';
import { mergeBarcodeDuplicates } from '../src/lib/scrapers/foodiepediaDedupe';

const apply = process.argv.includes('--apply');
const file = path.resolve(process.argv.find((a) => a.startsWith('--file='))?.slice(7) ?? '.data/foodiepedia/items.jsonl');

const rejectedFile = path.join(path.dirname(file), 'rejected.jsonl');
const partialFile = path.join(path.dirname(file), 'partial.jsonl');

async function main() {
  const { lines: parsedLines, skipped } = parseFoodiepediaJsonl(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const dedupe = mergeBarcodeDuplicates(parsedLines);
  const lines = dedupe.lines;
  const { rows: rejectedAll, skipped: rejectedSkipped } = parseFoodiepediaRejectedJsonl(
    fs.existsSync(rejectedFile) ? fs.readFileSync(rejectedFile, 'utf8') : ''
  );
  const rejected = withoutImportedIds(rejectedAll, lines);
  const { rows: partial } = parseFoodiepediaPartialJsonl(fs.existsSync(partialFile) ? fs.readFileSync(partialFile, 'utf8') : '');
  console.log(`${partial.length} calories-only products (kept as barcode identities + details; not searchable foods, macros are unknown)`);
  console.log(`${lines.length} unique products (${skipped} malformed/foreign lines skipped) in ${file}`);
  console.log(`${dedupe.merged.length} price-page products match exactly one /product/ product: the barcode is added to the existing row instead of creating a second one (${dedupe.ambiguous} ambiguous, kept separate)`);
  console.log(`${rejected.length} rejected products waiting for admin review (${rejectedSkipped} malformed lines skipped)`);
  if (!apply) {
    console.log('Dry run — pass --apply to write.');
    return;
  }
  const { supabase, isSupabaseConfigured, upsertFoodCatalogItemsToSupabase } = await import('../src/lib/supabase');
  const { queueRejectedItems } = await import('../src/lib/catalogReviewQueue');
  const { queueBarcodeIdentity, flushBarcodeIdentities } = await import('../src/lib/barcodeIdentities');
  if (!isSupabaseConfigured || !supabase) {
    console.error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set.');
    process.exit(2);
  }
  const deps = {
    saveItems: (items: Parameters<typeof upsertFoodCatalogItemsToSupabase>[0]) => upsertFoodCatalogItemsToSupabase(items),
    saveDetails: async (details: unknown[]) => {
      const { data, error } = await supabase.rpc('upsert_food_catalog_details', { p_items: details });
      return error ? { ok: false, saved: 0, error: error.message } : { ok: true, saved: Number(data) || 0 };
    },
  };
  const res = await importFoodiepediaLines(lines, deps);
  const partialRes = await importPartialDetails(partial, deps);
  for (const p of partial) queueBarcodeIdentity(partialToIdentity(p));
  const identities = await flushBarcodeIdentities();
  const queued = await queueRejectedItems(rejected.map(rejectedToQueueRow));
  console.log(JSON.stringify({ ...res, rejectedQueued: queued.saved, partialIdentities: identities, partialDetails: partialRes.details, partialError: partialRes.error, rejectedError: queued.error }, null, 2));
  if (res.error || partialRes.error || !queued.ok) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
