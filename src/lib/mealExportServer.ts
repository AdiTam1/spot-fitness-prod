/**
 * Server side of the meal export. Read-only, one trainee per request, <= 31 days per request.
 * Shared by `GET /api/export/trainee-meals` (coach/admin) and `GET /api/admin/meals-export` (admin).
 *
 * FOT: compact JSON only (no HTML, no images, no embeddings, no raw AI blobs unless the admin asks for
 * `trace=1`), `Cache-Control: no-store`, hard 413 cap. Nothing about the exported content is logged.
 */
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { checkRateLimit, sanitizeText } from '@/lib/serverAuth';
import { canCoachAccessTrainee, getSingleTraineeOutcomeFromServer } from '@/lib/serverStore';
import { listAiTracesForExport } from '@/lib/aiTracing';
import type { ApiTelemetryContext } from '@/lib/telemetry/withApiTelemetry';
import {
  EXPORT_MAX_DAYS_PER_REQUEST,
  EXPORT_MAX_RESPONSE_BYTES,
  buildMealExportChunk,
  exceedsResponseCap,
  makePseudonym,
  toExportItem,
  validateExportRange,
  type ExportAiTrace,
  type MealExportMode,
} from '@/lib/mealExport';

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' };

/** Keyed (HMAC) pseudonym: stable across requests, not reversible without AUTH_SECRET. */
export function pseudonymFor(traineeId: string): string {
  const key = process.env.AUTH_SECRET || 'dev-export-pseudonym-key';
  return makePseudonym(crypto.createHmac('sha256', key).update(`export-pseudonym:${traineeId}`).digest('hex'));
}

const RATE_PER_MINUTE: Record<string, number> = { coach: 40, admin: 120 };

export async function handleMealExport(
  request: NextRequest,
  ctx: ApiTelemetryContext,
  mode: MealExportMode
): Promise<NextResponse> {
  const auth = await authenticateActiveSession(request, { touchLastSeen: false });
  if (!auth.ok) return auth.response;
  const session = auth.session;
  ctx.setActor(session);
  ctx.setActionName(mode === 'admin' ? 'admin_meals_export' : 'coach_meals_export');

  if (mode === 'admin' ? session.role !== 'admin' : session.role === 'trainee') {
    return NextResponse.json(
      { error: mode === 'admin' ? 'גישה מותרת למנהל מערכת ראשי בלבד' : 'גישה למאמנים בלבד' },
      { status: 403, headers: NO_STORE }
    );
  }

  const rl = checkRateLimit(`meal-export:${session.id}`, RATE_PER_MINUTE[session.role] ?? 20, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `יותר מדי בקשות ייצוא. נסו שוב בעוד ${rl.resetInSec} שניות.` },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rl.resetInSec) } }
    );
  }

  const sp = request.nextUrl.searchParams;
  const traineeId = sanitizeText(sp.get('traineeId') || '', 80);
  if (!traineeId) {
    return NextResponse.json({ error: 'חסר מזהה מתאמן' }, { status: 400, headers: NO_STORE });
  }
  const range = validateExportRange(sp.get('from'), sp.get('to'), EXPORT_MAX_DAYS_PER_REQUEST);
  if (!range.ok) {
    return NextResponse.json({ error: range.messageHe, code: range.code }, { status: 400, headers: NO_STORE });
  }

  // Privacy default: admin exports are anonymized unless identifiers are explicitly requested.
  const identified = sp.get('anonymize') === '0';
  const anonymize = mode === 'admin' ? !identified : sp.get('anonymize') === '1';
  const includeTrace = mode === 'admin' && sp.get('trace') === '1';
  const isFirstChunk = sp.get('first') !== '0';

  const outcome = await getSingleTraineeOutcomeFromServer(traineeId);
  if (outcome.dbUnavailable) {
    return NextResponse.json({ error: 'מסד הנתונים אינו זמין כרגע, נסו שוב' }, { status: 503, headers: NO_STORE });
  }
  const trainee = outcome.trainee;
  if (!trainee) {
    return NextResponse.json({ error: 'מתאמן לא נמצא' }, { status: 404, headers: NO_STORE });
  }
  if (session.role === 'coach' && !canCoachAccessTrainee(session, trainee)) {
    return NextResponse.json({ error: 'אין הרשאה למתאמן זה' }, { status: 403, headers: NO_STORE });
  }

  let traceIndex: Map<string, ExportAiTrace> | undefined;
  if (includeTrace) {
    const rows = await listAiTracesForExport({ userId: trainee.id, from: range.from, to: range.to });
    traceIndex = new Map();
    for (const r of rows) {
      if (!r.mealDate || !r.mealSlotId) continue;
      const key = `${r.mealDate}|${r.mealSlotId}`;
      if (traceIndex.has(key)) continue; // newest first
      traceIndex.set(key, {
        traceId: r.id,
        createdAt: r.createdAt,
        model: r.model,
        mode: r.mode,
        promptText: r.promptText,
        parsedItems: r.parsedItems?.map((i) => toExportItem(i)),
        rawResponseSummary: r.rawResponseSummary,
        errorCode: r.errorCode,
        errorMessage: r.errorMessage,
      });
    }
  }

  const chunk = buildMealExportChunk(
    trainee,
    range.from,
    range.to,
    {
      mode,
      anonymize,
      includeAi: mode === 'admin',
      pseudonym: pseudonymFor,
      traceLookup: traceIndex ? (d, s) => traceIndex!.get(`${d}|${s}`) : undefined,
    },
    isFirstChunk
  );

  const body = JSON.stringify(chunk); // compact; compressed by the platform
  if (exceedsResponseCap(body)) {
    return NextResponse.json(
      {
        error: `תוצאת הייצוא גדולה מדי (מעל ${Math.round(EXPORT_MAX_RESPONSE_BYTES / 1000)}KB). בחרו טווח תאריכים קצר יותר.`,
        code: 'EXPORT_TOO_LARGE',
      },
      { status: 413, headers: NO_STORE }
    );
  }

  // Audit: counts only, never the exported content.
  ctx.recordAudit({
    category: 'admin',
    action: mode === 'admin' ? 'admin_meals_export' : 'coach_meals_export',
    targetTraineeId: trainee.id,
    metadata: { days: range.days, anonymized: anonymize, trace: includeTrace },
  });

  return new NextResponse(body, {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE },
  });
}
