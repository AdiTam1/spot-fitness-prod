import { runInBackground } from '@/lib/backgroundWork';
import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

import {
  generateSecureId,
  sanitizeText,
  verifyCsrfOrigin,
} from '@/lib/serverAuth';
import { authenticateActiveSession } from '@/lib/liveAuth';
import {
  getSingleTraineeOutcomeFromServer,
  getTraineePendingAiJobsOnServer,
  touchUserLastSeenOnServer,
  updateTraineeAtomic,
} from '@/lib/serverStore';
import {
  hasAnyRegisteredPushTarget,
  sendUnifiedPushToTrainee,
  stripDeadPushTargetsFromTrainee,
} from '@/lib/pushDispatcher';
import { getTodayIso } from '@/data/israeliFoodCatalog';
import { TraineeWebPushSubscriptionEntry } from '@/types/nutrition';

export async function POST(request: NextRequest) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json(
        { error: 'בקשה אינה מורשית' },
        { status: 403 }
      );
    }

    const auth = await authenticateActiveSession(request, { touchLastSeen: true });
    if (!auth.ok) {
      return auth.response;
    }
    const session = auth.session;

    let body: {
      op?: string;
      token?: string;
      deviceLabel?: string;
      platform?: string;
      isDeclarativeCapable?: boolean;
      endpoint?: string;
      subscription?: {
        endpoint?: string;
        keys?: {
          p256dh?: string;
          auth?: string;
        };
      };
      isInForeground?: boolean;
      aiMealReady?: boolean;
      coachMessages?: boolean;
      coachMealChanges?: boolean;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return NextResponse.json(
        { error: 'מבנה הבקשה אינו תקין (JSON)' },
        { status: 400 }
      );
    }

    const op = body?.op || '';
    const nowIso = new Date().toISOString();

    if (op === 'heartbeat') {
      runInBackground(
        touchUserLastSeenOnServer(
          session.role === 'trainee' ? 'trainee' : 'coach',
          session.id
        )
      );
      if (session.role === 'trainee') {
        const jobs = await getTraineePendingAiJobsOnServer(session.id).catch(() => null);
        const hasRunningJob = Array.isArray(jobs)
          ? jobs.some((j) => j.status === 'processing' && !j.acknowledged)
          : false;
        if (hasRunningJob) {
          await updateTraineeAtomic(session.id, (t) => ({
            ...t,
            lastForegroundState: {
              isInForeground: Boolean(body.isInForeground),
              updatedAt: nowIso,
            },
          })).catch(() => {});
        }
      }
      return NextResponse.json({ ok: true });
    }

    if (session.role !== 'trainee') {
      return NextResponse.json(
        { error: 'נדרשת התחברות כמתאמן' },
        { status: 403 }
      );
    }

    if (op === 'register-token') {
      const token =
        typeof body.token === 'string' ? body.token.trim().slice(0, 500) : '';
      if (!token || token.length < 20) {
        return NextResponse.json(
          { error: 'טוקן FCM אינו תקין' },
          { status: 400 }
        );
      }
      const deviceLabel =
        sanitizeText(body.deviceLabel || 'Android APK', 60) || 'Android APK';

      await updateTraineeAtomic(session.id, (t) => {
        const remaining = (t.fcmTokens || []).filter((x) => x.token !== token);
        const nextTokens = [
          {
            token,
            platform: 'android' as const,
            updatedAt: nowIso,
            deviceLabel,
          },
          ...remaining,
        ].slice(0, 5);
        return {
          ...t,
          fcmTokens: nextTokens,
        };
      });

      return NextResponse.json({ ok: true });
    }

    if (op === 'unregister-token') {
      const token =
        typeof body.token === 'string' ? body.token.trim().slice(0, 500) : '';
      await updateTraineeAtomic(session.id, (t) => ({
        ...t,
        fcmTokens: token
          ? (t.fcmTokens || []).filter((x) => x.token !== token)
          : [],
        lastForegroundState: {
          isInForeground: false,
          updatedAt: nowIso,
        },
      }));
      return NextResponse.json({ ok: true });
    }

    if (op === 'register-web-push') {
      const subEndpoint =
        typeof body.subscription?.endpoint === 'string'
          ? body.subscription.endpoint.trim().slice(0, 1000)
          : '';
      const p256dh =
        typeof body.subscription?.keys?.p256dh === 'string'
          ? body.subscription.keys.p256dh.trim().slice(0, 300)
          : '';
      const auth =
        typeof body.subscription?.keys?.auth === 'string'
          ? body.subscription.keys.auth.trim().slice(0, 200)
          : '';

      if (
        !subEndpoint.startsWith('https://') ||
        subEndpoint.length < 24 ||
        !p256dh ||
        !auth
      ) {
        return NextResponse.json(
          { error: 'מנוי Web Push אינו תקין' },
          { status: 400 }
        );
      }

      const platform: TraineeWebPushSubscriptionEntry['platform'] =
        body.platform === 'ios-pwa' ? 'ios-pwa' : 'web';
      const deviceLabel =
        sanitizeText(
          body.deviceLabel ||
            (platform === 'ios-pwa' ? 'iPhone (מסך הבית)' : 'דפדפן Web'),
          60
        ) || (platform === 'ios-pwa' ? 'iPhone (מסך הבית)' : 'דפדפן Web');

      const newEntry: TraineeWebPushSubscriptionEntry = {
        endpoint: subEndpoint,
        keys: { p256dh, auth },
        platform,
        updatedAt: nowIso,
        deviceLabel,
        isDeclarativeCapable: Boolean(body.isDeclarativeCapable),
      };

      await updateTraineeAtomic(session.id, (t) => {
        const remaining = (t.webPushSubscriptions || []).filter(
          (x) => x.endpoint !== subEndpoint
        );
        return {
          ...t,
          webPushSubscriptions: [newEntry, ...remaining].slice(0, 8),
        };
      });

      return NextResponse.json({ ok: true });
    }

    if (op === 'unregister-web-push') {
      const targetEndpoint =
        typeof body.endpoint === 'string'
          ? body.endpoint.trim().slice(0, 1000)
          : '';
      await updateTraineeAtomic(session.id, (t) => ({
        ...t,
        webPushSubscriptions: targetEndpoint
          ? (t.webPushSubscriptions || []).filter(
              (x) => x.endpoint !== targetEndpoint
            )
          : [],
        lastForegroundState: {
          isInForeground: false,
          updatedAt: nowIso,
        },
      }));
      return NextResponse.json({ ok: true });
    }

    if (op === 'update-preferences') {
      const liveOutcome = await getSingleTraineeOutcomeFromServer(session.id);
      if (liveOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: 'תקלה זמנית בחיבור למסד הנתונים — נסה שוב בעוד רגע', transient: true },
          { status: 503 }
        );
      }
      const liveTrainee = liveOutcome.trainee;
      if (!liveTrainee || liveTrainee.status !== 'active') {
        return NextResponse.json({ error: 'החשבון אינו פעיל' }, { status: 403 });
      }
      const { next: updatedPrefTrainee } = await updateTraineeAtomic(session.id, (t) => ({
        ...t,
        pushPreferences: {
          aiMealReady:
            typeof body.aiMealReady === 'boolean'
              ? body.aiMealReady
              : t.pushPreferences?.aiMealReady !== false,
          coachMessages:
            typeof body.coachMessages === 'boolean'
              ? body.coachMessages
              : t.pushPreferences?.coachMessages !== false,
          coachMealChanges:
            typeof body.coachMealChanges === 'boolean'
              ? body.coachMealChanges
              : t.pushPreferences?.coachMealChanges !== false,
        },
      }));
      if (!updatedPrefTrainee) {
        return NextResponse.json({ error: 'שגיאה בעדכון העדפות התראות' }, { status: 503 });
      }
      return NextResponse.json({
        ok: true,
        pushPreferences: updatedPrefTrainee.pushPreferences,
      });
    }

    if (op === 'test-self') {
      const liveOutcome = await getSingleTraineeOutcomeFromServer(session.id);
      if (liveOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: 'תקלה זמנית בחיבור למסד הנתונים — נסה שוב בעוד רגע', transient: true },
          { status: 503 }
        );
      }
      const liveTrainee = liveOutcome.trainee;
      if (!liveTrainee || liveTrainee.status !== 'active') {
        return NextResponse.json({ error: 'החשבון אינו פעיל' }, { status: 403 });
      }
      if (!hasAnyRegisteredPushTarget(liveTrainee)) {
        return NextResponse.json(
          {
            error:
              'המכשיר טרם נרשם לקבלת התראות. יש לאשר התראות קודם במסך הפרופיל.',
          },
          { status: 400 }
        );
      }

      const sendRes = await sendUnifiedPushToTrainee(liveTrainee, {
        pushId: generateSecureId('push'),
        title: 'בדיקת התראות SPOT 💪',
        body: `${liveTrainee.name}, התראות הדחיפה מוגדרות ועובדות במכשיר שלך!`,
        kind: 'test',
        screen: 'profile',
        date: getTodayIso(),
        origin: request.nextUrl.origin,
      });

      if (
        sendRes.invalidFcmTokens.length > 0 ||
        sendRes.expiredWebEndpoints.length > 0
      ) {
        await updateTraineeAtomic(session.id, (t) =>
          stripDeadPushTargetsFromTrainee(
            t,
            sendRes.invalidFcmTokens,
            sendRes.expiredWebEndpoints
          )
        );
      }

      if (sendRes.sentCount === 0 && sendRes.configError) {
        return NextResponse.json(
          { error: sendRes.configError },
          { status: 422 }
        );
      }

      if (sendRes.sentCount === 0) {
        return NextResponse.json(
          {
            error: `שליחת התראת הבדיקה נכשלה (${sendRes.errors[0] || 'שגיאת שליחה'})`,
          },
          { status: 502 }
        );
      }

      return NextResponse.json({ ok: true, sentCount: sendRes.sentCount });
    }

    return NextResponse.json({ error: 'פעולה לא חוקית' }, { status: 400 });
  } catch (error) {
    console.error('Push register error:', error);
    return NextResponse.json(
      { error: 'שגיאה בעדכון הגדרות ההתראות' },
      { status: 500 }
    );
  }
}
