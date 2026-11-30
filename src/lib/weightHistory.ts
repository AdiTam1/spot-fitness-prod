export interface WeighIn {
  date: string;
  weight: number;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Weigh-in recorded for exactly this date (latest entry wins), if any. */
export function getWeightForDate(history: WeighIn[], date: string): number | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].date === date) return history[i].weight;
  }
  return undefined;
}

/**
 * Records a weigh-in: one entry per date (re-saving a date replaces it) and the
 * "current weight" only moves when the saved date is the most recent dated entry,
 * so correcting a past day never rewrites today's weight.
 */
export function applyWeighIn(
  history: WeighIn[],
  currentWeight: number,
  date: string,
  weight: number
): { weightHistory: WeighIn[]; currentWeight: number } {
  const weightHistory = [...history.filter((w) => w.date !== date), { date, weight }];
  const isoDates = weightHistory.map((w) => w.date).filter((d) => ISO_RE.test(d));
  const latestIso = isoDates.length ? isoDates.reduce((a, b) => (a > b ? a : b)) : null;
  const isLatest = !ISO_RE.test(date) || latestIso === null || date >= latestIso;
  return { weightHistory, currentWeight: isLatest ? weight : currentWeight };
}
