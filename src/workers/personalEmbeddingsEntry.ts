/**
 * Worker job (Hetzner, never Vercel): embeds every active trainee's saved meals and personal foods ahead of time, so the
 * semantic saved-meal search (app search box + MCP search_food) finds them from the first search instead of filling in
 * 4 per search. Writes the same shared cache rows the live search reads (`search_query_embeddings`), under the same text
 * (`savedMealEmbedText` / `customFoodEmbedText`), so nothing is embedded twice.
 *
 * Safe to re-run: texts already in the cache cost one cache read and no AI call. Bounded by --max-new and --max-minutes;
 * stops early when Gemini answers 429/quota (cooldown). Does not use or charge the trainees' own search quota.
 */
import { embedSingleSearchQuery, formatVectorLiteral, isEmbeddingConfigured, isQueryEmbedInCooldown } from '@/lib/foodSemanticEngine';
import { customFoodEmbedText, embedKey, savedMealEmbedText } from '@/lib/personalSemantic';
import { getSingleTraineeWindowFromServer } from '@/lib/serverStore';
import { getCachedQueryEmbeddingTextSql, listActiveTraineeIdsPage, upsertCachedQueryEmbeddingAwaited } from '@/lib/supabase';
import type { TraineeProfile } from '@/types/nutrition';

/** A read window with no days: only the profile (saved meals, personal foods) is loaded. */
const NO_DAYS = { from: '9999-12-31', to: '9999-12-31' };

export interface PersonalEmbeddingsOptions {
  /** Stop after this many NEW embeddings (Gemini calls). */
  maxNew?: number;
  maxMinutes?: number;
  /** Count what is missing, embed nothing. */
  dryRun?: boolean;
  /** Pause between Gemini calls (ms). */
  delayMs?: number;
}

export interface PersonalEmbeddingsSummary {
  trainees: number;
  texts: number;
  alreadyCached: number;
  created: number;
  missing: number;
  failed: number;
  stoppedBecause: 'done' | 'max_new' | 'time' | 'gemini_cooldown' | 'too_many_failures' | 'not_configured' | 'db_error';
}

/** The distinct cache keys of one trainee's saved meals and personal foods (exported for tests). */
export function personalEmbedKeys(t: Pick<TraineeProfile, 'savedMeals' | 'customFoods'>): string[] {
  const keys = new Set<string>();
  for (const p of t.savedMeals || []) {
    if (!p?.id) continue;
    const k = embedKey(savedMealEmbedText(p.title, (p.items || []).map((i) => i?.name || '')));
    if (k.length >= 2) keys.add(k);
  }
  for (const c of t.customFoods || []) {
    const k = embedKey(customFoodEmbedText(c?.name || ''));
    if (k.length >= 2) keys.add(k);
  }
  return Array.from(keys);
}

export async function runPersonalEmbeddingsBackfill(opts: PersonalEmbeddingsOptions = {}): Promise<PersonalEmbeddingsSummary> {
  const maxNew = Math.max(1, Math.min(50_000, opts.maxNew ?? 3000));
  const deadline = Date.now() + Math.max(1, opts.maxMinutes ?? 30) * 60_000;
  const delayMs = Math.max(0, opts.delayMs ?? 120);
  const sum: PersonalEmbeddingsSummary = { trainees: 0, texts: 0, alreadyCached: 0, created: 0, missing: 0, failed: 0, stoppedBecause: 'done' };
  if (!opts.dryRun && !isEmbeddingConfigured()) return { ...sum, stoppedBecause: 'not_configured' };

  const seen = new Set<string>(); // the same text in two trainees' lists is one cache row
  let consecutiveFailures = 0;
  const PAGE = 500;
  for (let offset = 0; ; offset += PAGE) {
    const page = await listActiveTraineeIdsPage(offset, PAGE);
    if (!page) return { ...sum, stoppedBecause: 'db_error' };
    for (const id of page.ids) {
      let t: TraineeProfile | null = null;
      try {
        // Profile only (saved meals + personal foods live outside the day logs): no diary is loaded.
        t = await getSingleTraineeWindowFromServer(id, NO_DAYS.from, NO_DAYS.to);
      } catch {
        t = null;
      }
      if (!t) continue;
      sum.trainees++;
      for (const key of personalEmbedKeys(t)) {
        if (seen.has(key)) continue;
        seen.add(key);
        sum.texts++;
        if (await getCachedQueryEmbeddingTextSql(key)) {
          sum.alreadyCached++;
          continue;
        }
        if (opts.dryRun) {
          sum.missing++;
          continue;
        }
        if (sum.created >= maxNew) return { ...sum, stoppedBecause: 'max_new' };
        if (Date.now() > deadline) return { ...sum, stoppedBecause: 'time' };
        if (isQueryEmbedInCooldown()) return { ...sum, stoppedBecause: 'gemini_cooldown' };
        const vec = await embedSingleSearchQuery(key);
        if (!vec) {
          sum.failed++;
          consecutiveFailures++;
          if (isQueryEmbedInCooldown()) return { ...sum, stoppedBecause: 'gemini_cooldown' };
          if (consecutiveFailures >= 5) return { ...sum, stoppedBecause: 'too_many_failures' };
          continue;
        }
        if (await upsertCachedQueryEmbeddingAwaited(key, key, formatVectorLiteral(vec))) {
          sum.created++;
          consecutiveFailures = 0;
        } else {
          sum.failed++;
          if (++consecutiveFailures >= 5) return { ...sum, stoppedBecause: 'too_many_failures' };
        }
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    if (page.rows < PAGE) break;
  }
  return sum;
}
