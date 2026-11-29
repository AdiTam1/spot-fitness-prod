import type { WorkerHealthSummary } from './workerHealth';

/**
 * Warning shown before a heavy sync is started from the admin dashboard (it runs inside a Vercel function and
 * consumes function time). It only appears while the nightly Hetzner worker is healthy and already does the same
 * job, so an owner whose worker is not set up (or has stopped) is never nagged.
 */
export type VercelRunKind = 'catalog' | 'source' | 'images' | 'embeddings' | 'openfoodfacts';

const WHAT_THE_WORKER_DOES: Record<VercelRunKind, string> = {
  catalog: 'מסנכרן את כל מקורות הקטלוג',
  source: 'מסנכרן את כל מקורות הקטלוג (כולל המקור הזה)',
  images: 'מעלה לענן את תור התמונות',
  embeddings: 'משלים את אינדוקס ה-Embeddings',
  openfoodfacts: 'טוען את Open Food Facts ישראל מהייצוא המלא (דומפ חודשי; ה-API של OFF חוסם בוטים אנונימיים)',
};

function agoText(hours: number | null): string {
  if (hours === null) return 'לאחרונה';
  if (hours < 1) return 'לפני פחות משעה';
  if (hours < 48) return `לפני ${Math.round(hours)} שעות`;
  return `לפני ${Math.round(hours / 24)} ימים`;
}

/** Returns the confirmation text, or null when no warning is needed. */
export function buildVercelRunWarning(
  health: Pick<WorkerHealthSummary, 'neverRan' | 'workerStale' | 'hoursSinceWorkerRun'>,
  kind: VercelRunKind
): string | null {
  // Open Food Facts via the API does not work from servers, regardless of the worker.
  if (kind !== 'openfoodfacts' && (health.neverRan || health.workerStale)) return null;
  const when =
    kind === 'openfoodfacts' ? '' : `ה-Worker הלילי (Hetzner) רץ ${agoText(health.hoursSinceWorkerRun)} `;
  const what =
    kind === 'openfoodfacts'
      ? `ה-Worker ${WHAT_THE_WORKER_DOES[kind]}.`
      : `ו${WHAT_THE_WORKER_DOES[kind]} בכל לילה.`;
  return (
    `${when}${what}\n\n` +
    'הרצה מכאן פועלת בתוך פונקציה ב-Vercel וצורכת זמן ריצה (ב-Hobby המכסה מוגבלת) — בדרך כלל אין בכך צורך.\n\n' +
    'להמשיך בכל זאת?'
  );
}
