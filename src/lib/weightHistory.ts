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
 * Keeps `YYYY-MM-DD` entries in ascending date order. Entries that are not plain ISO dates (the
 * "התחלה" start label, onboarding datetimes) keep the position they already have, so
 * `history[0]` stays the starting weight and a back-filled day never ends up last.
 */
export function sortIsoWeighIns(history: WeighIn[]): WeighIn[] {
  const isoSorted = history
    .filter((w) => ISO_RE.test(w.date))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let next = 0;
  return history.map((w) => (ISO_RE.test(w.date) ? isoSorted[next++] : w));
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
  const weightHistory = sortIsoWeighIns([...history.filter((w) => w.date !== date), { date, weight }]);
  const isoDates = weightHistory.map((w) => w.date).filter((d) => ISO_RE.test(d));
  const latestIso = isoDates.length ? isoDates.reduce((a, b) => (a > b ? a : b)) : null;
  const isLatest = !ISO_RE.test(date) || latestIso === null || date >= latestIso;
  return { weightHistory, currentWeight: isLatest ? weight : currentWeight };
}
