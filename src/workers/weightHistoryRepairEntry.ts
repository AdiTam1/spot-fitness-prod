/**
 * Worker job (Hetzner, never Vercel), one-off: repairs weigh-in histories that the old MCP log_body broke.
 * log_body used to sort the whole history by string (the undated "התחלה" start entry sorted after the ISO dates)
 * and stopped moving the current weight once the start entry was last. The app expects undated entries before the
 * dated ones (sortIsoWeighIns / applyWeighIn). This puts undated entries first (their own order kept), the dated
 * ones in date order, and sets the current weight to the latest dated weigh-in, only for histories that are out of
 * that order. Entries that the old 60-entry cap dropped cannot be recovered.
 *
 * Run with --dry-run first: it reports what it would change and writes nothing.
 */
import { getSingleTraineeWindowFromServer, updateTraineeAtomic } from '@/lib/serverStore';
import { listActiveTraineeIdsPage } from '@/lib/supabase';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const NO_DAYS = { from: '9999-12-31', to: '9999-12-31' };

type WeighIn = { date: string; weight: number };

/** null when the history is already in the app's order (exported for tests). */
export function repairWeighIns(history: WeighIn[] | undefined, currentWeight: number): { weightHistory: WeighIn[]; currentWeight: number } | null {
  const h = Array.isArray(history) ? history : [];
  const undated = h.filter((w) => !ISO_RE.test(w.date));
  const dated = h.filter((w) => ISO_RE.test(w.date)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const fixed = [...undated, ...dated];
  const same = fixed.length === h.length && fixed.every((w, i) => w === h[i]);
  if (same) return null;
  const latest = dated.length ? dated[dated.length - 1].weight : currentWeight;
  return { weightHistory: fixed, currentWeight: latest };
}

export interface WeightRepairSummary {
  trainees: number;
  outOfOrder: number;
  repaired: number;
  failed: number;
  samples: { traineeId: string; before: string[]; after: string[]; currentWeight: [number, number] }[];
  stoppedBecause: 'done' | 'db_error';
}

export async function runWeightHistoryRepair(opts: { dryRun?: boolean } = {}): Promise<WeightRepairSummary> {
  const sum: WeightRepairSummary = { trainees: 0, outOfOrder: 0, repaired: 0, failed: 0, samples: [], stoppedBecause: 'done' };
  const PAGE = 200;
  for (let offset = 0; ; offset += PAGE) {
    const page = await listActiveTraineeIdsPage(offset, PAGE);
    if (!page) return { ...sum, stoppedBecause: 'db_error' };
    for (const id of page.ids) {
      sum.trainees += 1;
      try {
        const t = await getSingleTraineeWindowFromServer(id, NO_DAYS.from, NO_DAYS.to);
        if (!t) continue;
        const fix = repairWeighIns(t.weightHistory, t.currentWeight);
        if (!fix) continue;
        sum.outOfOrder += 1;
        if (sum.samples.length < 10) {
          sum.samples.push({
            traineeId: id,
            before: (t.weightHistory || []).slice(-4).map((w) => w.date),
            after: fix.weightHistory.slice(-4).map((w) => w.date),
            currentWeight: [t.currentWeight, fix.currentWeight],
          });
        }
        if (opts.dryRun) continue;
        // Recomputed inside the atomic update from the fresh row, so a weigh-in saved meanwhile is not lost.
        await updateTraineeAtomic(id, (fresh) => {
          const f = repairWeighIns(fresh.weightHistory, fresh.currentWeight);
          return f ? { ...fresh, weightHistory: f.weightHistory, currentWeight: f.currentWeight } : null;
        });
        sum.repaired += 1;
      } catch {
        sum.failed += 1;
      }
    }
    if (page.rows < PAGE) break;
  }
  return sum;
}
