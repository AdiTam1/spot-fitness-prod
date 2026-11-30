import { NextResponse } from 'next/server';
import { getSessionFromRequest, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';
import { getR2Config } from '@/lib/r2Storage';
import { offloadTraineeInlineBase64ToR2 } from '@/lib/mediaOffload';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/admin/media-offload  { traineeId }
 * Admin-only diagnostic: runs the base64 -> R2 offload for ONE trainee synchronously
 * (no waitUntil, no throttle) and returns exactly what happened, including errors.
 */
export const POST = withTelemetryHandler('/api/admin/media-offload', async (request, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }
  const session = getSessionFromRequest(request);
  if (!session || session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(session);

  const body = (await request.json().catch(() => ({}))) as { traineeId?: string };
  const traineeId = sanitizeText(body.traineeId || '', 80);
  if (!traineeId) {
    return NextResponse.json({ error: 'traineeId חסר' }, { status: 400 });
  }

  const cfg = getR2Config();
  const diag: { errors: string[]; found?: number; thrown?: string } = { errors: [] };
  const result = await offloadTraineeInlineBase64ToR2(traineeId, 15, diag);
  return NextResponse.json(
    {
      traineeId,
      config: {
        privateConfigured: cfg.privateConfigured,
        privateDriver: cfg.privateDriver,
        privateBucket: cfg.privateBucket,
      },
      ...result,
      found: diag.found ?? null,
      uploadErrors: diag.errors,
      thrown: diag.thrown ?? null,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
});
