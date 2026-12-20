#!/usr/bin/env node
/**
 * SPOT FITNESS — admin meal export straight from the database (ZERO Vercel Fast Origin Transfer).
 *
 * Reads with the service-role key from the admin's own machine and writes the same compact JSON that
 * `/api/admin/meals-export` serves (it reuses src/lib/mealExport.ts: same fields, same suspicion flags).
 * Use it for BIG analyses (many trainees / months); use the admin UI for quick looks.
 *
 * Run through tsx (it imports the TypeScript export library):
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   npx tsx scripts/export-meals.mjs --from=2026-11-01 --to=2026-11-30 --trainees=id1,id2 [options]
 *
 * Options:
 *   --trainees=a,b,c   trainee ids (default: none)           --all   every trainee (read in batches of 5 by id)
 *   --identified       include name/email/phone (default: anonymized, pseudonymous ids)
 *   --trace            attach persisted raw AI traces (only the newest ~250 exist)
 *   --flagged-only     keep only meals with at least one suspicion flag
 *   --out=FILE         output path (default ./meal-export-<from>_<to>.json)
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (required), EXPORT_PSEUDONYM_KEY (optional: keeps pseudonyms
 * stable across runs; otherwise a random key is used and printed as a warning).
 * Privacy: the file contains health data. Do not paste identified exports into external AI tools.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import {
  buildMealExportChunk,
  makePseudonym,
  toExportItem,
  validateExportRange,
  EXPORT_TIME_DISCLAIMER_HE,
} from '../src/lib/mealExport.ts';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.length ? v.join('=') : true];
  })
);

export const TRAINEE_COLUMNS =
  'id, name, email, phone, goal, current_weight, target_weight, tolerance_percent, workout_template, rest_template, weight_history, weekly_check_ins, logs';

export function rowToTrainee(row) {
  const meta = row.logs && typeof row.logs === 'object' && row.logs.__profile_meta && typeof row.logs.__profile_meta === 'object'
    ? row.logs.__profile_meta
    : {};
  return {
    id: String(row.id),
    name: String(row.name || ''),
    email: String(row.email || ''),
    phone: String(row.phone || ''),
    goal: String(row.goal || ''),
    currentWeight: Number(row.current_weight) || 0,
    targetWeight: Number(row.target_weight) || 0,
    tolerancePercent: Number(row.tolerance_percent) || 10,
    workoutTemplate: row.workout_template,
    restTemplate: row.rest_template,
    enableWorkoutRestSplit: Boolean(meta.enableWorkoutRestSplit),
    // dated target history (past days keep the targets in force then)
    ...(Array.isArray(meta.targetHistory) && meta.targetHistory.length > 0 ? { targetHistory: meta.targetHistory } : {}),
    weightHistory: Array.isArray(row.weight_history) ? row.weight_history : [],
    weeklyCheckIns: Array.isArray(row.weekly_check_ins) ? row.weekly_check_ins : [],
    logs: row.logs && typeof row.logs === 'object' ? row.logs : {},
  };
}

async function main() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
    process.exit(2);
  }
  const range = validateExportRange(args.from, args.to, 800);
  if (!range.ok) {
    console.error(range.messageHe);
    process.exit(2);
  }
  const supabase = createClient(url, key, { auth: { persistSession: false } });
  let ids = typeof args.trainees === 'string' ? args.trainees.split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (args.all) {
    const { data, error } = await supabase.from('trainees').select('id');
    if (error) throw new Error(error.message);
    ids = data.map((r) => String(r.id));
  }
  if (ids.length === 0) {
    console.error('Pass --trainees=id1,id2 or --all');
    process.exit(2);
  }

  const pKey = process.env.EXPORT_PSEUDONYM_KEY || crypto.randomBytes(16).toString('hex');
  if (!process.env.EXPORT_PSEUDONYM_KEY) console.warn('EXPORT_PSEUDONYM_KEY not set: pseudonyms differ between runs.');
  const pseudonym = (id) => makePseudonym(crypto.createHmac('sha256', pKey).update(`export-pseudonym:${id}`).digest('hex'));
  const anonymize = !args.identified;

  const out = [];
  let meals = 0;
  let flagged = 0;
  for (let i = 0; i < ids.length; i += 5) {
    const batch = ids.slice(i, i + 5);
    const { data, error } = await supabase.from('trainees').select(TRAINEE_COLUMNS).in('id', batch);
    if (error) throw new Error(error.message);
    for (const row of data) {
      const trainee = rowToTrainee(row);
      let traces;
      if (args.trace) {
        const { data: tr } = await supabase
          .from('ai_trace_conversations')
          .select('id, created_at, meal_date, meal_slot_id, model, mode, error_code, error_message, prompt_text:payload->>promptText, parsed_items:payload->parsedItems, raw:payload->>rawResponseSummary')
          .eq('user_id', trainee.id)
          .gte('meal_date', range.from)
          .lte('meal_date', range.to)
          .order('created_at', { ascending: false });
        traces = new Map();
        for (const t of tr || []) {
          const k = `${t.meal_date}|${t.meal_slot_id}`;
          if (traces.has(k)) continue;
          traces.set(k, {
            traceId: t.id, createdAt: t.created_at, model: t.model, mode: t.mode, promptText: t.prompt_text,
            parsedItems: Array.isArray(t.parsed_items) ? t.parsed_items.map((x) => toExportItem(x)) : undefined,
            rawResponseSummary: typeof t.raw === 'string' ? t.raw.slice(0, 4000) : undefined,
            errorCode: t.error_code, errorMessage: t.error_message,
          });
        }
      }
      const chunk = buildMealExportChunk(trainee, range.from, range.to, {
        mode: 'admin', anonymize, includeAi: true, pseudonym,
        traceLookup: traces ? (d, s) => traces.get(`${d}|${s}`) : undefined,
      });
      if (args['flagged-only']) {
        chunk.days = chunk.days
          .map((d) => ({ ...d, meals: d.meals.filter((m) => m.flags?.length) }))
          .filter((d) => d.meals.length);
      }
      for (const d of chunk.days) for (const m of d.meals) { meals++; if (m.flags?.length) flagged++; }
      out.push(chunk);
    }
  }
  const file = typeof args.out === 'string' ? args.out : `meal-export-${range.from}_${range.to}.json`;
  fs.writeFileSync(
    file,
    JSON.stringify({
      schema: 'spot-meal-export-bundle/1',
      anonymized: anonymize,
      range: { from: range.from, to: range.to },
      timeDisclaimer: EXPORT_TIME_DISCLAIMER_HE,
      trainees: out,
    })
  );
  console.log(`Wrote ${file}: ${out.length} trainees, ${meals} meals, ${flagged} flagged. Anonymized: ${anonymize}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
