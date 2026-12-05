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
import { attachBarcodesFromPartials, mergeBarcodeDuplicates } from '../src/lib/scrapers/foodiepediaDedupe';

const apply = process.argv.includes('--apply');
const file = path.resolve(process.argv.find((a) => a.startsWith('--file='))?.slice(7) ?? '.data/foodiepedia/items.jsonl');

const rejectedFile = path.join(path.dirname(file), 'rejected.jsonl');
const partialFile = path.join(path.dirname(file), 'partial.jsonl');

async function main() {
  const { lines: parsedLines, skipped } = parseFoodiepediaJsonl(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  // Merging needs the log table (so every merge can be reviewed / undone). With the table missing it is switched off.
  const supa = await import('../src/lib/supabase');
  const { loadUndonePairs, recordMerges } = await import('../src/lib/catalogMergeLog');
  let undone = new Set<string>();
  let logReady: boolean | null = null; // null = Supabase not configured here (dry run without env): not checked
  if (supa.isSupabaseConfigured && supa.supabase) {
    const r = await loadUndonePairs();
    logReady = r.tableReady;
    undone = r.pairs;
  }
  const dedupe =
    logReady === false
      ? { lines: parsedLines, merged: [], ambiguous: 0 }
      : mergeBarcodeDuplicates(parsedLines, undone);
  const { rows: partialAll } = parseFoodiepediaPartialJsonl(fs.existsSync(partialFile) ? fs.readFileSync(partialFile, 'utf8') : '');
  // A page that was calories-only earlier and has full values now is an item: drop its stale partial row.
  const itemIds = new Set(dedupe.lines.map((l) => l.item.id));
  const partial = partialAll.filter((p) => !itemIds.has(p.id));
  const attach = attachBarcodesFromPartials(dedupe.lines, partial);
  const lines = attach.lines;
  const { rows: rejectedAll, skipped: rejectedSkipped } = parseFoodiepediaRejectedJsonl(
    fs.existsSync(rejectedFile) ? fs.readFileSync(rejectedFile, 'utf8') : ''
  );
  const rejected = withoutImportedIds(rejectedAll, lines);
  console.log(`${attach.attached.length} calories-only price pages match exactly one /product/ product: the barcode is added to that product (${attach.ambiguous} ambiguous, skipped)`);
  console.log(`${partial.length} calories-only products (kept as barcode identities + details; not searchable foods, macros are unknown)`);
  console.log(`${lines.length} unique products (${skipped} malformed/foreign lines skipped) in ${file}`);
  if (logReady === false) {
    console.log('catalog_merge_log does not exist (run migration 20261206_catalog_merge_log.sql): duplicate merging is OFF, price-page products are imported as separate rows.');
  } else {
    console.log(
      `${dedupe.merged.length} price-page products match exactly one /product/ product: the barcode is added to the existing row instead of creating a second one (${dedupe.ambiguous} ambiguous, kept separate, ${undone.size} pairs an admin undid are skipped)${logReady === null ? ' [merge log not checked: no Supabase env]' : ''}`
    );
  }
  console.log(`${rejected.length} rejected products waiting for admin review (${rejectedSkipped} malformed lines skipped)`);
  if (!apply) {
    console.log('Dry run — pass --apply to write.');
    return;
  }
  const { supabase, isSupabaseConfigured, upsertFoodCatalogItemsToSupabase } = supa;
  const { queueRejectedItems } = await import('../src/lib/catalogReviewQueue');
  const { queueBarcodeIdentity, flushBarcodeIdentities } = await import('../src/lib/barcodeIdentities');
  if (!isSupabaseConfigured || !supabase) {
    console.error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set.');
    process.exit(2);
  }
  // Log every merge BEFORE writing anything: if this fails nothing is imported, so no merge exists without a record.
  if (dedupe.merged.length > 0) {
    const rec = await recordMerges(dedupe.merged);
    if (!rec.ok) {
      console.error(`Could not record the merges (${rec.error}). Nothing was imported.`);
      process.exit(1);
    }
    console.log(`${rec.saved} merges recorded in catalog_merge_log (review / undo them in the admin dashboard).`);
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
