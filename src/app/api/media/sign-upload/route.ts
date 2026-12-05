import { NextRequest, NextResponse } from 'next/server';
import { authenticateActiveSession } from '@/lib/liveAuth';
import {
  checkRateLimit,
  generateSecureId,
  sanitizeNumber,
  sanitizeText,
  verifyCsrfOrigin,
} from '@/lib/serverAuth';
import { authorizeTraineeAiTargetOnServer } from '@/lib/serverStore';
import { supabase } from '@/lib/supabase';
import { getTodayIso } from '@/data/israeliFoodCatalog';
import {
  buildMediaViewUrl,
  ensurePrivateMealMediaBucketIfPossible,
  extFromMediaMimeType,
  MAX_MEAL_MEDIA_BYTES,
  MEAL_MEDIA_BUCKET,
} from '@/lib/mediaServer';
import { createR2PresignedPutUrl, getR2Config } from '@/lib/r2Storage';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

const ALLOWED_MEDIA_KINDS = new Set([
  'meal',
  'preset',
  'custom_food',
  'ai_job',
  'tool',
  'meal_chat',
]);

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/png',
  'image/heic',
  'image/heif',
]);

export const POST = withTelemetryHandler('/api/media/sign-upload', async (request: NextRequest, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    ctx.setErrorCode('CSRF_REJECTED', 'מקור בקשה לא מורשה');
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }

  const auth = await authenticateActiveSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);
  ctx.setActionName('sign_upload');

  const rl = checkRateLimit(`media-sign:${session.id}`, 45, 60);
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'מגבלת העלאות תמונה');
    return NextResponse.json(
      { error: 'בוצעו יותר מדי העלאות תמונה בדקה האחרונה, המתן רגע' },
      { status: 429 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'גוף בקשה לא תקין' }, { status: 400 });
  }

  const rawKind = typeof body.kind === 'string' ? body.kind.trim() : 'meal';
  const kind = ALLOWED_MEDIA_KINDS.has(rawKind) ? rawKind : 'meal';
  const allowInlineFallback = kind !== 'meal_chat';
  const contentTypeRaw0 =
    typeof body.contentType === 'string'
      ? body.contentType.toLowerCase().trim()
      : 'image/jpeg';
  const contentTypeRaw =
    contentTypeRaw0 === 'image/jpg' ? 'image/jpeg' : contentTypeRaw0;
  if (!ALLOWED_IMAGE_MIMES.has(contentTypeRaw)) {
    return NextResponse.json(
      { error: 'סוג קובץ תמונה אינו נתמך' },
      { status: 400 }
    );
  }
  const byteSize = Math.round(
    sanitizeNumber(body.byteSize, 1, MAX_MEAL_MEDIA_BYTES, 1)
  );
  if (Number(body.byteSize) > MAX_MEAL_MEDIA_BYTES) {
    return NextResponse.json(
      { error: 'תמונה חורגת ממגבלת הגודל (עד 3.5MB)' },
      { status: 400 }
    );
  }

  const requestedTraineeId = sanitizeText(body.traineeId, 80);
  if (session.role === 'trainee' && requestedTraineeId && requestedTraineeId !== session.id) {
    return NextResponse.json(
      { error: 'אין הרשאה להעלות תמונה למתאמן אחר' },
      { status: 403 }
    );
  }

  let ownerPrefix: string;
  if (session.role === 'trainee') {
    ownerPrefix = `trainees/${session.id}`;
  } else if (kind === 'meal_chat' && !requestedTraineeId) {
    return NextResponse.json(
      { error: 'חסר מזהה מתאמן להעלאת תמונת צ׳אט' },
      { status: 400 }
    );
  } else if (requestedTraineeId) {
    const authTarget = await authorizeTraineeAiTargetOnServer(
      session,
      requestedTraineeId
    );
    if (!authTarget.ok) {
      return NextResponse.json(
        { error: authTarget.error },
        { status: authTarget.status }
      );
    }
    ownerPrefix = `trainees/${requestedTraineeId}`;
  } else {
    ownerPrefix = `coaches/${session.id}`;
  }

  const ext = extFromMediaMimeType(contentTypeRaw);
  const dateFolder = getTodayIso().replace(/[^0-9-]/g, '') || 'misc';
  const safeKind = kind === 'custom_food' ? 'custom_food' : kind;
  const objectPath = `${ownerPrefix}/${safeKind}/${dateFolder}/${generateSecureId('img')}.${ext}`;

  const r2Cfg = getR2Config();
  if ((r2Cfg.privateDriver === 'r2' || r2Cfg.privateDriver === 'dual') && r2Cfg.privateConfigured) {
    const presigned = await createR2PresignedPutUrl({
      bucket: r2Cfg.privateBucket,
      key: objectPath,
      contentType: contentTypeRaw,
      expiresSeconds: 120,
    });
    if (presigned.ok && presigned.url) {
      return NextResponse.json({
        ok: true,
        uploadMode: 'r2-raw' as const,
        driver: r2Cfg.privateDriver,
        bucketName: r2Cfg.privateBucket,
        objectPath,
        signedUrl: presigned.url,
        mimeType: contentTypeRaw,
        expiresSeconds: presigned.expiresSeconds ?? 120,
        byteSize,
        mediaUrl: buildMediaViewUrl(objectPath),
      });
    }
    if (r2Cfg.privateDriver === 'r2') {
      return NextResponse.json(
        {
          ok: false,
          fallbackToInline: allowInlineFallback,
          error: presigned.error || 'לא ניתן להנפיק כתובת העלאה חתומה ב-R2',
        },
        { status: 503 }
      );
    }
  }

  const bucketCheck = await ensurePrivateMealMediaBucketIfPossible();
  if (!bucketCheck.ok || !supabase) {
    return NextResponse.json(
      {
        ok: false,
        fallbackToInline: allowInlineFallback,
        error: bucketCheck.error || 'אחסון מדיה אינו זמין להעלאה',
      },
      { status: 503 }
    );
  }

  const { data: signedData, error: signErr } = await supabase.storage
    .from(MEAL_MEDIA_BUCKET)
    .createSignedUploadUrl(objectPath, { upsert: true });

  if (signErr || !signedData?.signedUrl) {
    return NextResponse.json(
      {
        ok: false,
        fallbackToInline: allowInlineFallback,
        error: signErr?.message || 'לא ניתן להנפיק כתובת העלאה חתומה',
      },
      { status: 503 }
    );
  }

  let normalizedSignedUrl = signedData.signedUrl;
  if (normalizedSignedUrl.startsWith('/')) {
    const sbBase = (
      process.env.SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      ''
    )
      .trim()
      .replace(/\/+$/, '');
    if (sbBase) {
      normalizedSignedUrl = normalizedSignedUrl.startsWith('/storage/v1')
        ? `${sbBase}${normalizedSignedUrl}`
        : `${sbBase}/storage/v1${normalizedSignedUrl}`;
    }
  }

  return NextResponse.json({
    ok: true,
    uploadMode: 'supabase-form' as const,
    driver: 'minio' as const,
    bucketName: MEAL_MEDIA_BUCKET,
    objectPath,
    signedUrl: normalizedSignedUrl,
    mimeType: contentTypeRaw,
    token: signedData.token,
    byteSize,
    mediaUrl: buildMediaViewUrl(objectPath),
  });
});
