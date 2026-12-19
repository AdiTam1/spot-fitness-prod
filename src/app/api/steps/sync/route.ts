import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

import {
  getSessionFromRequest,
  sanitizeNumber,
  signStepsSyncToken,
  verifyCsrfOrigin,
  verifyStepsSyncToken,
} from '@/lib/serverAuth';
import { authenticateActiveSession } from '@/lib/liveAuth';
import {
  getTraineeAuthStateFromServer,
  updateTraineeAtomic,
} from '@/lib/serverStore';
import { DailyLog, StepsOverride, StepsSyncSource } from '@/types/nutrition';
import {
  isDeviceStepsSource,
  readDayStepsState,
  shouldAcceptDeviceReading,
  stepsFieldsEqual,
  writeDayStepsState,
  type DeviceStepsSource,
} from '@/lib/stepsOverride';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';


const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface IncomingStepEntry {
  date?: unknown;
  steps?: unknown;
  source?: unknown;
  syncedAt?: unknown;
}

export const GET = withTelemetryHandler('/api/steps/sync', async (request, ctx) => {
  const auth = await authenticateActiveSession(request, { touchLastSeen: true });
  if (!auth.ok) {
    ctx.setErrorCode(auth.code, auth.message);
    return auth.response;
  }
  ctx.setActor(auth.session);
  if (auth.session.role !== 'trainee') {
    return NextResponse.json(
      { error: 'נדרשת התחברות כמתאמן' },
      { status: 403 }
    );
  }

  return NextResponse.json(
    {
      ok: true,
      traineeId: auth.session.id,
      syncToken: signStepsSyncToken(auth.session.id, auth.sessionVersion),
    },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
});

export const POST = withTelemetryHandler('/api/steps/sync', async (request, ctx) => {
  try {
    if (!verifyCsrfOrigin(request)) {
      ctx.setErrorCode('CSRF_BLOCKED', 'בקשה אינה מורשית');
      return NextResponse.json(
        { error: 'בקשה אינה מורשית' },
        { status: 403 }
      );
    }

    let authorizedTraineeId: string | null = null;
    let syncOrigin: 'foreground_cookie' | 'background_worker' = 'foreground_cookie';
    const cookieSession = getSessionFromRequest(request);
    if (cookieSession?.role === 'trainee') {
      const auth = await authenticateActiveSession(request, {
        touchLastSeen: true,
      });
      if (!auth.ok) {
        ctx.setErrorCode(auth.code, auth.message);
        return auth.response;
      }
      authorizedTraineeId = auth.session.id;
    } else {
      const authHeader = request.headers.get('authorization') || '';
      const bearer = authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : '';
      const parsedToken = verifyStepsSyncToken(bearer);
      if (parsedToken) {
        syncOrigin = 'background_worker';
        const liveTrainee = await getTraineeAuthStateFromServer(
          parsedToken.traineeId
        );
        if (liveTrainee?.dbUnavailable) {
          ctx.setErrorCode('AUTH_DB_UNAVAILABLE', liveTrainee.dbError || 'DB error');
          return NextResponse.json(
            { error: 'תקלה זמנית במסד הנתונים', code: 'DB_UNAVAILABLE' },
            { status: 503 }
          );
        }
        if (!liveTrainee || liveTrainee.status !== 'active') {
          ctx.setErrorCode('ACCOUNT_BLOCKED', 'החשבון אינו פעיל');
          return NextResponse.json(
            { error: 'החשבון אינו פעיל', code: 'ACCOUNT_BLOCKED' },
            { status: 403 }
          );
        }
        if ((liveTrainee.sessionVersion ?? 1) !== parsedToken.sv) {
          ctx.setErrorCode('SESSION_REVOKED', 'הסשן פג תוקף מרחוק');
          return NextResponse.json(
            { error: 'הסשן פג תוקף מרחוק', code: 'SESSION_REVOKED' },
            { status: 401 }
          );
        }
        authorizedTraineeId = parsedToken.traineeId;
      }
    }

    if (!authorizedTraineeId) {
      ctx.setErrorCode('UNAUTHENTICATED', 'נדרש אימות מתאמן תקף לסנכרון צעדים');
      return NextResponse.json(
        { error: 'נדרש אימות מתאמן תקף לסנכרון צעדים' },
        { status: 401 }
      );
    }
    ctx.setActor({ id: authorizedTraineeId, role: 'trainee' });
    ctx.setActionName(syncOrigin);

    let body: { entries?: unknown };
    try {
      body = (await request.json()) as { entries?: unknown };
    } catch {
      return NextResponse.json({ error: 'גוף בקשה לא תקין' }, { status: 400 });
    }
    const rawEntries = Array.isArray(body?.entries)
      ? (body.entries as IncomingStepEntry[]).slice(0, 14)
      : [];

    if (rawEntries.length === 0) {
      return NextResponse.json({ ok: true, synced: {} });
    }

    const nowIso = new Date().toISOString();
    const cleanedEntries = rawEntries
      .map((item) => {
        const date = typeof item?.date === 'string' ? item.date.trim() : '';
        // Device sources only: this endpoint is trainee-authenticated and trainees cannot enter manual steps.
        const source = item?.source;
        if (!ISO_DATE_RE.test(date) || !isDeviceStepsSource(source)) {
          return null;
        }
        const steps = Math.round(sanitizeNumber(item.steps, 0, 150000, 0));
        const syncedAt =
          typeof item.syncedAt === 'string' && Number.isFinite(Date.parse(item.syncedAt.slice(0, 40)))
            ? item.syncedAt.slice(0, 40)
            : nowIso;
        return { date, steps, source: source as DeviceStepsSource, syncedAt };
      })
      .filter((e): e is NonNullable<typeof e> => Boolean(e));

    if (cleanedEntries.length === 0) {
      return NextResponse.json(
        { error: 'לא נמצאו רשומות צעדים תקינות לעדכון' },
        { status: 400 }
      );
    }

    // What the client should now show for each day: the EFFECTIVE steps (device reading combined with any coach override).
    const syncedResult: Record<
      string,
      {
        steps: number;
        stepsSource: StepsSyncSource;
        stepsSyncedAt: string;
        deviceSteps?: number;
        deviceStepsSource?: DeviceStepsSource;
        deviceStepsSyncedAt?: string;
        stepsOverride?: StepsOverride | null;
      }
    > = {};

    const { next: updatedStepsTrainee } = await updateTraineeAtomic(
      authorizedTraineeId,
      (existing) => {
        const nextLogs: Record<string, DailyLog> = { ...existing.logs };
        let changed = false;

        for (const entry of cleanedEntries) {
          const dayLog: DailyLog = nextLogs[entry.date] || {
            date: entry.date,
            dayType: 'workout',
            waterCups: 0,
            waterGoal: 12,
            weightKg: existing.currentWeight,
            meals: {},
          };

          // The reading always lands in deviceSteps* (never in the coach override); a lower reading than the stored
          // device reading is refused (guards a fall back from watch to phone-only counting).
          const state = readDayStepsState(dayLog);
          const incoming = { steps: entry.steps, source: entry.source, syncedAt: entry.syncedAt };
          // The same reading again (only a newer timestamp) is not rewritten, to spare DB writes.
          const sameReading = Boolean(
            state.device &&
              state.device.steps === incoming.steps &&
              state.device.source === incoming.source &&
              state.device.syncedAt
          );
          let finalDay = dayLog;
          if (!sameReading && shouldAcceptDeviceReading(state.device, incoming, 'lower')) {
            const nextDay = writeDayStepsState(dayLog, { device: incoming, override: state.override });
            if (!stepsFieldsEqual(dayLog, nextDay)) finalDay = nextDay;
          }
          if (finalDay !== dayLog) {
            nextLogs[entry.date] = finalDay;
            changed = true;
          }
          syncedResult[entry.date] = {
            steps: finalDay.steps ?? 0,
            stepsSource: finalDay.stepsSource || entry.source,
            stepsSyncedAt: finalDay.stepsSyncedAt || nowIso,
            ...(typeof finalDay.deviceSteps === 'number' ? { deviceSteps: finalDay.deviceSteps } : {}),
            ...(finalDay.deviceStepsSource ? { deviceStepsSource: finalDay.deviceStepsSource } : {}),
            ...(finalDay.deviceStepsSyncedAt ? { deviceStepsSyncedAt: finalDay.deviceStepsSyncedAt } : {}),
            stepsOverride: finalDay.stepsOverride ?? null,
          };
        }

        if (!changed) return existing;
        return { ...existing, logs: nextLogs };
      }
    );

    if (!updatedStepsTrainee) {
      return NextResponse.json({ error: 'מתאמן לא נמצא' }, { status: 404 });
    }

    const latestSynced = cleanedEntries[cleanedEntries.length - 1];
    ctx.recordAudit({
      category: 'steps',
      action:
        syncOrigin === 'background_worker'
          ? 'steps_synced_bg_worker'
          : 'steps_synced_fg',
      targetTraineeId: authorizedTraineeId,
      metadata: {
        daysCount: cleanedEntries.length,
        latestDate: latestSynced?.date,
        latestSteps: latestSynced?.steps,
        source: latestSynced?.source,
      },
    });

    return NextResponse.json(
      { ok: true, synced: syncedResult },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (error) {
    console.error('Steps sync API error:', error);
    ctx.setErrorCode('STEPS_SYNC_ERROR', error instanceof Error ? error.message : '');
    return NextResponse.json(
      { error: 'שגיאה בסנכרון הצעדים לשרת' },
      { status: 500 }
    );
  }
});
