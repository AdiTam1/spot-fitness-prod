import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

import {
  checkRateLimit,
  clearSessionCookie,
  generateSecureId,
  sanitizeNumber,
  sanitizeText,
  verifyCsrfOrigin,
} from '@/lib/serverAuth';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { runInBackground } from '@/lib/backgroundWork';
import { notifyChatMessagePush } from '@/lib/chatPushNotifier';
import {
  authorizeTraineeAiTargetOnServer,
  canCoachAccessTrainee,
  getSingleTraineeOutcomeFromServer,
  getTraineeChatSyncStampOnServer,
  updateTraineeAtomic,
} from '@/lib/serverStore';
import {
  buildMediaViewUrl,
  extractMediaPathFromUrl,
} from '@/lib/mediaServer';
import {
  applyDeleteToChatMessages,
  applyEditToChatMessages,
  buildMealChatThreadKey,
  buildReplyToMessageSnapshot,
  canSenderAddChatPhotos,
  countActiveChatPhotosBySender,
  getEffectiveMealChat,
  getEffectiveMealChatReadState,
  getEffectivePresetChat,
  getEffectivePresetChatReadState,
  materializeLegacyMealChatOnWrite,
  materializeLegacyPresetChatOnWrite,
  MAX_CHAT_MESSAGES_PER_THREAD,
  MAX_CHAT_MESSAGE_LENGTH,
  MAX_CHAT_QUOTED_TARGETS,
} from '@/lib/mealChat';
import { BadJsonBodyError, withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';
import {
  DailyLog,
  LoggedMealEntry,
  MealChatMessage,
  MealChatQuotedTarget,
  MealChatReadState,
  MealChatTargetKind,
  NutritionTemplate,
  SavedMealPreset,
  TraineeProfile,
} from '@/types/nutrition';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateChatPhotoUrls(
  rawUrls: unknown,
  traineeId: string
): { ok: true; urls: string[] } | { ok: false; error: string } {
  if (rawUrls === undefined || rawUrls === null) {
    return { ok: true, urls: [] };
  }
  if (!Array.isArray(rawUrls)) {
    return { ok: false, error: 'פורמט תמונות בצ׳אט אינו תקין' };
  }
  const cleanPrefix = `trainees/${traineeId}/meal_chat/`;
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const item of rawUrls.slice(0, 10)) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'כתובת תמונה אינה תקינה' };
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.toLowerCase().startsWith('data:')) {
      return {
        ok: false,
        error: 'תמונות בצ׳אט חייבות לעלות לאחסון לפני השליחה',
      };
    }
    const mediaPath = extractMediaPathFromUrl(trimmed);
    if (!mediaPath || !mediaPath.startsWith(cleanPrefix)) {
      return {
        ok: false,
        error: 'נתיב תמונת הצ׳אט אינו מורשה או אינו תקין',
      };
    }
    const canonical = buildMediaViewUrl(mediaPath);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      normalized.push(canonical);
    }
  }

  return { ok: true, urls: normalized };
}

function sanitizeQuotedTargetsInput(raw: unknown): MealChatQuotedTarget[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const result: MealChatQuotedTarget[] = [];
  for (const entry of raw.slice(0, MAX_CHAT_QUOTED_TARGETS)) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const itemId = sanitizeText(obj.itemId, 60);
    const name = sanitizeText(obj.name, 90);
    if (!itemId || !name) continue;
    const componentId = sanitizeText(obj.componentId, 60) || undefined;
    const parentDishName = sanitizeText(obj.parentDishName, 90) || undefined;
    const unitLabel = sanitizeText(obj.unitLabel, 40) || undefined;
    const grams =
      obj.grams !== undefined && Number.isFinite(Number(obj.grams)) && Number(obj.grams) > 0
        ? Math.round(sanitizeNumber(obj.grams, 0.1, 20000, 0) * 10) / 10
        : undefined;
    const calories =
      obj.calories !== undefined &&
      Number.isFinite(Number(obj.calories)) &&
      Number(obj.calories) >= 0
        ? Math.round(sanitizeNumber(obj.calories, 0, 50000, 0))
        : undefined;
    result.push({
      itemId,
      ...(componentId ? { componentId } : {}),
      name,
      ...(parentDishName ? { parentDishName } : {}),
      ...(grams !== undefined ? { grams } : {}),
      ...(calories !== undefined ? { calories } : {}),
      ...(unitLabel ? { unitLabel } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
}

function nextMonotonicIso(existingIsoStrings: Array<string | undefined>): string {
  let maxMs = Date.now();
  for (const iso of existingIsoStrings) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms >= maxMs) {
      maxMs = ms + 1;
    }
  }
  return new Date(maxMs).toISOString();
}

function maxIsoTimestamp(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

function jsonWithPayloadKb(body: Record<string, unknown>, status = 200): NextResponse {
  const jsonText = JSON.stringify(body);
  const payloadKB = Math.round(Buffer.byteLength(jsonText, 'utf8') / 1024);
  return new NextResponse(jsonText, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      'x-spot-payload-kb': String(payloadKB),
    },
  });
}

function resolveChatThreadParams(input: {
  targetKind?: unknown;
  date?: unknown;
  mealSlotId?: unknown;
  presetId?: unknown;
}):
  | {
      ok: true;
      targetKind: MealChatTargetKind;
      date: string;
      mealSlotId: string;
      presetId: string;
      threadKey: string;
    }
  | { ok: false; error: string } {
  const rawKind = String(input.targetKind || '').trim();
  const date = sanitizeText(input.date, 20);
  const mealSlotId = sanitizeText(input.mealSlotId, 60);
  const presetId = sanitizeText(input.presetId, 60);

  if (rawKind === 'saved_preset' || (!rawKind && presetId)) {
    if (!presetId) {
      return { ok: false, error: 'חסר מזהה ארוחה שמורה' };
    }
    return {
      ok: true,
      targetKind: 'saved_preset',
      date: '',
      mealSlotId: '',
      presetId,
      threadKey: buildMealChatThreadKey({ targetKind: 'saved_preset', presetId }),
    };
  }

  if (rawKind === 'logged_meal' || !rawKind) {
    if (!DATE_RE.test(date) || !mealSlotId) {
      return { ok: false, error: 'חסרים תאריך או מזהה ארוחה תקינים' };
    }
    return {
      ok: true,
      targetKind: 'logged_meal',
      date,
      mealSlotId,
      presetId: '',
      threadKey: buildMealChatThreadKey({ targetKind: 'logged_meal', date, mealSlotId }),
    };
  }

  return { ok: false, error: 'סוג שיחה אינו תקין' };
}

export const GET = withTelemetryHandler('/api/chat', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) {
    ctx.setErrorCode(auth.diagCode, auth.message);
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);

  const rl = checkRateLimit(`chat-get:${session.id}`, 120, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'בוצעו יותר מדי בקשות צ׳אט — המתן רגע' },
      { status: 429, headers: { 'Retry-After': String(rl.resetInSec) } }
    );
  }

  const { searchParams } = new URL(request.url);
  const reqTraineeId = sanitizeText(searchParams.get('traineeId') || '', 80);
  const since = sanitizeText(searchParams.get('since') || '', 120);

  if (session.role === 'trainee' && reqTraineeId && reqTraineeId !== session.id) {
    ctx.setErrorCode('FORBIDDEN', 'אין הרשאה לצפות בצ׳אט של מתאמן אחר');
    return NextResponse.json({ error: 'אין הרשאה לצפות בצ׳אט זה' }, { status: 403 });
  }

  const targetTraineeId = session.role === 'trainee' ? session.id : reqTraineeId;
  if (!targetTraineeId) {
    return NextResponse.json({ error: 'חסר מזהה מתאמן' }, { status: 400 });
  }

  const parsedTarget = resolveChatThreadParams({
    targetKind: searchParams.get('targetKind'),
    date: searchParams.get('date'),
    mealSlotId: searchParams.get('mealSlotId'),
    presetId: searchParams.get('presetId'),
  });
  if (!parsedTarget.ok) {
    return NextResponse.json({ error: parsedTarget.error }, { status: 400 });
  }

  if (session.role !== 'trainee') {
    const authTarget = await authorizeTraineeAiTargetOnServer(session, targetTraineeId);
    if (!authTarget.ok) {
      return NextResponse.json({ error: authTarget.error }, { status: authTarget.status });
    }
  }

  const preStamp = await getTraineeChatSyncStampOnServer(targetTraineeId);
  if (session.role === 'trainee' && preStamp.status && preStamp.status !== 'active') {
    const blocked = NextResponse.json(
      { error: 'החשבון אינו פעיל', code: 'ACCOUNT_BLOCKED' },
      { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
    return clearSessionCookie(blocked);
  }

  if (since && preStamp.stamp && since === preStamp.stamp) {
    ctx.setActionName('chat_get_not_modified');
    ctx.setAiUsage({ diag: { payloadKB: 0, notModified: true } });
    return jsonWithPayloadKb({ notModified: true, chatSyncStamp: preStamp.stamp });
  }

  const outcome = await getSingleTraineeOutcomeFromServer(targetTraineeId);
  if (outcome.dbUnavailable) {
    return NextResponse.json(
      { error: outcome.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
      { status: 503 }
    );
  }
  const trainee = outcome.trainee;
  if (!trainee) {
    return NextResponse.json({ error: 'מתאמן לא נמצא' }, { status: 404 });
  }
  if (session.role === 'trainee') {
    if (trainee.status !== 'active') {
      const blocked = NextResponse.json(
        { error: 'החשבון אינו פעיל', code: 'ACCOUNT_BLOCKED' },
        { status: 403, headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
      return clearSessionCookie(blocked);
    }
  } else if (!canCoachAccessTrainee(session, trainee)) {
    return NextResponse.json({ error: 'אין הרשאה לצפות בצ׳אט זה' }, { status: 403 });
  }

  let chat: MealChatMessage[] = [];
  let chatReadState: MealChatReadState | undefined;

  if (parsedTarget.targetKind === 'saved_preset') {
    const preset = (trainee.savedMeals || []).find((m) => m.id === parsedTarget.presetId);
    if (!preset) {
      return NextResponse.json({ error: 'הארוחה השמורה לא נמצאה' }, { status: 404 });
    }
    chat = getEffectivePresetChat(preset, trainee);
    chatReadState = getEffectivePresetChatReadState(preset, chat);
  } else {
    const meal = trainee.logs?.[parsedTarget.date]?.meals?.[parsedTarget.mealSlotId];
    if (meal) {
      chat = getEffectiveMealChat(meal, { date: parsedTarget.date, trainee });
      chatReadState = getEffectiveMealChatReadState(meal, chat);
    }
  }

  const freshStamp = (await getTraineeChatSyncStampOnServer(targetTraineeId)).stamp;
  ctx.setActionName('chat_get');
  return jsonWithPayloadKb({
    ok: true,
    targetKind: parsedTarget.targetKind,
    ...(parsedTarget.date ? { date: parsedTarget.date } : {}),
    ...(parsedTarget.mealSlotId ? { mealSlotId: parsedTarget.mealSlotId } : {}),
    ...(parsedTarget.presetId ? { presetId: parsedTarget.presetId } : {}),
    chat,
    ...(chatReadState ? { chatReadState } : {}),
    chatSyncStamp: freshStamp,
  });
});

export const POST = withTelemetryHandler('/api/chat', async (request: NextRequest, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    ctx.setErrorCode('CSRF_REJECTED', 'מקור בקשה לא מורשה');
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }

  const auth = await authenticateActiveSession(request, { touchLastSeen: true });
  if (!auth.ok) {
    ctx.setErrorCode(auth.diagCode, auth.message);
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);

  const rl = checkRateLimit(`chat-post:${session.id}`, 60, 60);
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'יותר מדי פעולות צ׳אט');
    return NextResponse.json(
      { error: 'בוצעו יותר מדי פעולות צ׳אט בדקה האחרונה, המתן רגע' },
      { status: 429, headers: { 'Retry-After': String(rl.resetInSec) } }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof BadJsonBodyError) throw err;
    return NextResponse.json({ error: 'גוף בקשה לא תקין' }, { status: 400 });
  }

  const action = String(body.action || '').trim();
  if (!['send', 'edit', 'delete', 'mark-read'].includes(action)) {
    return NextResponse.json({ error: 'פעולת צ׳אט אינה חוקית' }, { status: 400 });
  }

  const reqTraineeId = sanitizeText(body.traineeId, 80);
  if (session.role === 'trainee' && reqTraineeId && reqTraineeId !== session.id) {
    return NextResponse.json({ error: 'אין הרשאה לפעולה על מתאמן אחר' }, { status: 403 });
  }
  const targetTraineeId = session.role === 'trainee' ? session.id : reqTraineeId;
  if (!targetTraineeId) {
    return NextResponse.json({ error: 'חסר מזהה מתאמן' }, { status: 400 });
  }

  const parsedTarget = resolveChatThreadParams({
    targetKind: body.targetKind,
    date: body.date,
    mealSlotId: body.mealSlotId,
    presetId: body.presetId,
  });
  if (!parsedTarget.ok) {
    return NextResponse.json({ error: parsedTarget.error }, { status: 400 });
  }

  if (session.role !== 'trainee') {
    const authTarget = await authorizeTraineeAiTargetOnServer(session, targetTraineeId);
    if (!authTarget.ok) {
      return NextResponse.json({ error: authTarget.error }, { status: authTarget.status });
    }
  } else {
    const selfCheck = await getSingleTraineeOutcomeFromServer(session.id);
    if (selfCheck.dbUnavailable) {
      return NextResponse.json(
        { error: selfCheck.dbError || 'מסד הנתונים אינו זמין כרגע', transient: true },
        { status: 503 }
      );
    }
    if (!selfCheck.trainee || selfCheck.trainee.status !== 'active') {
      const blocked = NextResponse.json(
        { error: 'החשבון אינו פעיל', code: 'ACCOUNT_BLOCKED' },
        { status: 403 }
      );
      return clearSessionCookie(blocked);
    }
  }

  const photoCheck = validateChatPhotoUrls(body.photoUrls, targetTraineeId);
  if (!photoCheck.ok) {
    return NextResponse.json({ error: photoCheck.error }, { status: 400 });
  }
  const cleanPhotoUrls = photoCheck.urls;
  const cleanText = sanitizeText(body.text, MAX_CHAT_MESSAGE_LENGTH);
  const clientMessageId = sanitizeText(body.clientMessageId, 80) || undefined;
  const messageId = sanitizeText(body.messageId, 80);
  const replyToMessageId = sanitizeText(
    body.replyToMessageId ??
      (body.replyToMessage && typeof body.replyToMessage === 'object'
        ? (body.replyToMessage as { messageId?: unknown }).messageId
        : ''),
    80
  );
  const quotedTargets = sanitizeQuotedTargetsInput(body.quotedTargets);
  const promoteToSlotId =
    session.role !== 'trainee' ? sanitizeText(body.promoteToSlotId, 50) : '';

  if (action === 'send') {
    if (!cleanText && cleanPhotoUrls.length === 0) {
      return NextResponse.json(
        { error: 'נא להזין הודעה או לצרף תמונה' },
        { status: 400 }
      );
    }
  } else if (action === 'edit' || action === 'delete') {
    if (!messageId) {
      return NextResponse.json({ error: 'חסר מזהה הודעה' }, { status: 400 });
    }
    if (action === 'edit' && body.text !== undefined && !cleanText && body.photoUrls === undefined) {
      // Final emptiness check runs with stored photos inside the CAS callback
    }
  }

  let errorStatus = 0;
  let errorMsg = '';
  let idempotentReplay = false;
  let noopRead = false;
  let promotedOptionText = '';
  let resultChat: MealChatMessage[] = [];
  let resultReadState: MealChatReadState | undefined;
  let sentMessage: MealChatMessage | undefined;

  const { next: updatedTrainee } = await updateTraineeAtomic(targetTraineeId, (t) => {
    errorStatus = 0;
    errorMsg = '';
    idempotentReplay = false;
    noopRead = false;
    promotedOptionText = '';
    sentMessage = undefined;

    if (session.role === 'trainee' && t.status !== 'active') {
      errorStatus = 403;
      errorMsg = 'החשבון אינו פעיל';
      return t;
    }
    if (session.role !== 'trainee' && !canCoachAccessTrainee(session, t)) {
      errorStatus = 403;
      errorMsg = 'אין הרשאה לפעולה עבור מתאמן זה';
      return t;
    }

    const senderName = session.role === 'trainee' ? t.name || session.name : session.name;
    const senderRole = session.role;

    const mutateThread = (
      currentChat: MealChatMessage[],
      currentReadState: MealChatReadState | undefined
    ): {
      nextChat: MealChatMessage[];
      nextReadState?: MealChatReadState;
      changed: boolean;
      sentMessage?: MealChatMessage;
    } | null => {
      if (action === 'send') {
        if (clientMessageId) {
          const existingReplay = currentChat.find(
            (m) => m.clientMessageId === clientMessageId && m.senderId === session.id
          );
          if (existingReplay) {
            idempotentReplay = true;
            return { nextChat: currentChat, nextReadState: currentReadState, changed: false };
          }
        }

        if (!canSenderAddChatPhotos(currentChat, session.id, cleanPhotoUrls.length)) {
          errorStatus = 400;
          errorMsg = 'ניתן לצרף עד 10 תמונות פעילות למשתמש בשיחה זו';
          return null;
        }

        const nowIso = nextMonotonicIso([
          ...currentChat.map((m) => m.createdAt),
          currentReadState?.traineeLastReadAt,
          currentReadState?.coachLastReadAt,
        ]);

        const replyTarget = replyToMessageId
          ? currentChat.find((m) => m.id === replyToMessageId)
          : undefined;

        const newMsg: MealChatMessage = {
          id: generateSecureId('chatm'),
          ...(clientMessageId ? { clientMessageId } : {}),
          senderId: session.id,
          senderName,
          senderRole,
          text: cleanText,
          ...(cleanPhotoUrls.length > 0 ? { photoUrls: cleanPhotoUrls } : {}),
          ...(quotedTargets ? { quotedTargets } : {}),
          ...(replyTarget ? { replyToMessage: buildReplyToMessageSnapshot(replyTarget) } : {}),
          createdAt: nowIso,
        };

        const nextChat = [...currentChat, newMsg].slice(-MAX_CHAT_MESSAGES_PER_THREAD);
        const nextReadState: MealChatReadState =
          senderRole === 'trainee'
            ? {
                ...(currentReadState || {}),
                traineeLastReadAt: maxIsoTimestamp(currentReadState?.traineeLastReadAt, nowIso),
              }
            : {
                ...(currentReadState || {}),
                coachLastReadAt: maxIsoTimestamp(currentReadState?.coachLastReadAt, nowIso),
                lastCoachReaderName: session.name,
                lastCoachReaderId: session.id,
              };
        return { nextChat, nextReadState, changed: true, sentMessage: newMsg };
      }

      if (action === 'edit') {
        const target = currentChat.find((m) => m.id === messageId);
        if (!target) {
          errorStatus = 404;
          errorMsg = 'ההודעה לא נמצאה';
          return null;
        }
        if (target.senderId !== session.id) {
          errorStatus = 403;
          errorMsg = 'ניתן לערוך רק הודעות שכתבת בעצמך';
          return null;
        }
        if (body.photoUrls !== undefined) {
          const prevPhotosCount = target.deleted ? 0 : target.photoUrls?.length || 0;
          const activeByOtherMsgs =
            countActiveChatPhotosBySender(currentChat, session.id) - prevPhotosCount;
          if (activeByOtherMsgs + cleanPhotoUrls.length > 10) {
            errorStatus = 400;
            errorMsg = 'ניתן לצרף עד 10 תמונות פעילות למשתמש בשיחה זו';
            return null;
          }
        }

        const editRes = applyEditToChatMessages({
          messages: currentChat,
          messageId,
          actorId: session.id,
          text: body.text !== undefined ? cleanText : target.text,
          ...(body.photoUrls !== undefined ? { photoUrls: cleanPhotoUrls } : {}),
          nowIso: new Date().toISOString(),
        });
        if (!editRes.ok) {
          errorStatus =
            editRes.error === 'NOT_FOUND'
              ? 404
              : editRes.error === 'FORBIDDEN'
              ? 403
              : 400;
          errorMsg =
            editRes.error === 'ALREADY_DELETED'
              ? 'לא ניתן לערוך הודעה שנמחקה'
              : editRes.error === 'EMPTY'
              ? 'ההודעה אינה יכולה להישאר ריקה'
              : 'שגיאה בעריכת ההודעה';
          return null;
        }
        return {
          nextChat: editRes.messages,
          nextReadState: currentReadState,
          changed: true,
        };
      }

      if (action === 'delete') {
        const delRes = applyDeleteToChatMessages(currentChat, messageId, session.id);
        if (!delRes.ok) {
          errorStatus = delRes.error === 'NOT_FOUND' ? 404 : 403;
          errorMsg =
            delRes.error === 'FORBIDDEN'
              ? 'ניתן למחוק רק הודעות שכתבת בעצמך'
              : 'ההודעה לא נמצאה';
          return null;
        }
        return {
          nextChat: delRes.messages,
          nextReadState: currentReadState,
          changed: true,
        };
      }

      // action === 'mark-read'
      const latestMsgIso =
        currentChat.length > 0 ? currentChat[currentChat.length - 1].createdAt : undefined;
      const markIso = maxIsoTimestamp(new Date().toISOString(), latestMsgIso)!;

      if (senderRole === 'trainee') {
        const prevRead = currentReadState?.traineeLastReadAt;
        const alreadyCaughtUp = Boolean(prevRead && (!latestMsgIso || prevRead >= latestMsgIso));
        if (alreadyCaughtUp) {
          noopRead = true;
          return { nextChat: currentChat, nextReadState: currentReadState, changed: false };
        }
        return {
          nextChat: currentChat,
          nextReadState: {
            ...(currentReadState || {}),
            traineeLastReadAt: markIso,
          },
          changed: true,
        };
      }

      const prevCoachRead = currentReadState?.coachLastReadAt;
      const coachCaughtUp = Boolean(
        prevCoachRead && (!latestMsgIso || prevCoachRead >= latestMsgIso)
      );
      if (coachCaughtUp) {
        noopRead = true;
        return { nextChat: currentChat, nextReadState: currentReadState, changed: false };
      }
      return {
        nextChat: currentChat,
        nextReadState: {
          ...(currentReadState || {}),
          coachLastReadAt: markIso,
          lastCoachReaderName: session.name,
          lastCoachReaderId: session.id,
        },
        changed: true,
      };
    };

    if (parsedTarget.targetKind === 'saved_preset') {
      const currentSaved = t.savedMeals || [];
      const targetPreset = currentSaved.find((m) => m.id === parsedTarget.presetId);
      if (!targetPreset) {
        errorStatus = 404;
        errorMsg = 'הארוחה השמורה לא נמצאה';
        return t;
      }

      const materialized = materializeLegacyPresetChatOnWrite(targetPreset, t);
      const mutated = mutateThread(materialized.chat, materialized.chatReadState);
      if (!mutated) return t;

      let finalChat = mutated.nextChat;
      let createdMsg = mutated.sentMessage;
      if (action === 'send' && promoteToSlotId && senderRole !== 'trainee' && createdMsg) {
        promotedOptionText = `${targetPreset.title} (${targetPreset.items
          .map((i) => i.name)
          .join(' + ')} · ${Math.round(targetPreset.totalCalories)} קק״ל · ${Math.round(
          targetPreset.totalProtein
        )}g חלבון)`;
        const updatedMsg: MealChatMessage = {
          ...createdMsg,
          promotedOptionText,
        };
        createdMsg = updatedMsg;
        finalChat = finalChat.map((m) => (m.id === updatedMsg.id ? updatedMsg : m));
      }

      sentMessage = createdMsg;
      resultChat = finalChat;
      resultReadState = mutated.nextReadState;
      if (!mutated.changed && Array.isArray(targetPreset.chat)) {
        return t;
      }

      const nowIso = new Date().toISOString();
      const nextSavedMeals: SavedMealPreset[] = currentSaved.map((m) => {
        if (m.id !== targetPreset.id) return m;
        let nextLegacyQuestion = m.coachQuestion;
        if (nextLegacyQuestion && senderRole !== 'trainee' && action === 'send' && cleanText) {
          nextLegacyQuestion = {
            ...nextLegacyQuestion,
            reply: cleanText.slice(0, 600),
            repliedAt: nowIso,
            repliedBy: session.name,
            status: 'answered',
            recommendedPromoted:
              Boolean(promoteToSlotId) || nextLegacyQuestion.recommendedPromoted,
          };
        }
        return {
          ...m,
          chat: finalChat,
          ...(mutated.nextReadState ? { chatReadState: mutated.nextReadState } : {}),
          ...(nextLegacyQuestion ? { coachQuestion: nextLegacyQuestion } : {}),
          updatedAt: nowIso,
        };
      });

      const addPromoToTemplate = (tpl: NutritionTemplate): NutritionTemplate => {
        if (!promoteToSlotId || !promotedOptionText) return tpl;
        return {
          ...tpl,
          meals: tpl.meals.map((slot) =>
            slot.id === promoteToSlotId
              ? {
                  ...slot,
                  recommendedOptions: Array.from(
                    new Set([...(slot.recommendedOptions || []), promotedOptionText])
                  ).slice(0, 12),
                }
              : slot
          ),
        };
      };

      const nextPushHistory =
        action === 'mark-read' && senderRole === 'trainee'
          ? (t.pushHistory || []).map((entry) => {
              const matchesPreset =
                entry.presetId === parsedTarget.presetId ||
                entry.sourceChatKey === parsedTarget.threadKey;
              return matchesPreset && !entry.readAt ? { ...entry, readAt: nowIso } : entry;
            })
          : t.pushHistory;

      return {
        ...t,
        savedMeals: nextSavedMeals,
        ...(promoteToSlotId && promotedOptionText
          ? {
              workoutTemplate: addPromoToTemplate(t.workoutTemplate),
              restTemplate: addPromoToTemplate(t.restTemplate),
            }
          : {}),
        ...(nextPushHistory !== t.pushHistory ? { pushHistory: nextPushHistory } : {}),
      };
    }

    // parsedTarget.targetKind === 'logged_meal'
    const dayLog: DailyLog = t.logs?.[parsedTarget.date] || {
      date: parsedTarget.date,
      dayType: 'workout',
      waterCups: 0,
      waterGoal: 12,
      weightKg: t.currentWeight,
      meals: {},
    };
    const existingMeal = dayLog.meals?.[parsedTarget.mealSlotId];
    if (!existingMeal && action !== 'send') {
      if (action === 'mark-read') {
        noopRead = true;
        resultChat = [];
        return t;
      }
      errorStatus = 404;
      errorMsg = 'הארוחה לא נמצאה';
      return t;
    }

    const baseMeal: LoggedMealEntry = existingMeal || {
      mealSlotId: parsedTarget.mealSlotId,
      items: [],
      updatedAt: new Date().toLocaleTimeString('he-IL', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jerusalem',
      }),
    };

    const materialized = materializeLegacyMealChatOnWrite(baseMeal, {
      date: parsedTarget.date,
      trainee: t,
    });
    const mutated = mutateThread(materialized.chat, materialized.chatReadState);
    if (!mutated) return t;

    sentMessage = mutated.sentMessage;
    resultChat = mutated.nextChat;
    resultReadState = mutated.nextReadState;
    if (!mutated.changed && Array.isArray(existingMeal?.chat)) {
      return t;
    }

    let nextCoachFeedback = baseMeal.coachFeedback;
    let nextCoachFeedbackAuthor = baseMeal.coachFeedbackAuthor;
    let nextCoachFeedbackAt = baseMeal.coachFeedbackAt;
    if (action === 'edit') {
      const editedLegacy = mutated.nextChat.find(
        (m) => m.id === messageId && m.legacySource === 'coach_feedback'
      );
      if (editedLegacy) {
        nextCoachFeedback = editedLegacy.text;
        nextCoachFeedbackAuthor = editedLegacy.senderName;
      }
    } else if (action === 'delete') {
      const originalTarget = materialized.chat.find((m) => m.id === messageId);
      if (originalTarget?.legacySource === 'coach_feedback') {
        nextCoachFeedback = undefined;
        nextCoachFeedbackAuthor = undefined;
        nextCoachFeedbackAt = undefined;
      }
    }

    const nowIso = new Date().toISOString();
    const shouldClearTraineeMealReadIndicators =
      action === 'mark-read' && senderRole === 'trainee';

    const updatedMeal: LoggedMealEntry = {
      ...baseMeal,
      chat: mutated.nextChat,
      ...(mutated.nextReadState ? { chatReadState: mutated.nextReadState } : {}),
      coachFeedback: nextCoachFeedback,
      coachFeedbackAuthor: nextCoachFeedbackAuthor,
      coachFeedbackAt: nextCoachFeedbackAt,
      ...(shouldClearTraineeMealReadIndicators && baseMeal.coachEditState
        ? {
            coachEditState: {
              ...baseMeal.coachEditState,
              unreadBanner: false,
            },
          }
        : {}),
    };

    const nextAlerts =
      shouldClearTraineeMealReadIndicators && Array.isArray(t.coachMealAlerts)
        ? t.coachMealAlerts.map((a) =>
            a.date === parsedTarget.date && a.mealSlotId === parsedTarget.mealSlotId
              ? { ...a, dismissed: true, shownOnJournalVisit: true }
              : a
          )
        : t.coachMealAlerts;

    const nextPushHistory =
      shouldClearTraineeMealReadIndicators && Array.isArray(t.pushHistory)
        ? t.pushHistory.map((entry) => {
            const matchesThread =
              entry.sourceChatKey === parsedTarget.threadKey ||
              (entry.targetMealSlotId === parsedTarget.mealSlotId &&
                (!entry.targetDate || entry.targetDate === parsedTarget.date));
            return matchesThread && !entry.readAt ? { ...entry, readAt: nowIso } : entry;
          })
        : t.pushHistory;

    return {
      ...t,
      ...(nextAlerts ? { coachMealAlerts: nextAlerts } : {}),
      ...(nextPushHistory ? { pushHistory: nextPushHistory } : {}),
      logs: {
        ...(t.logs || {}),
        [parsedTarget.date]: {
          ...dayLog,
          meals: {
            ...(dayLog.meals || {}),
            [parsedTarget.mealSlotId]: updatedMeal,
          },
        },
      },
    };
  });

  if (errorStatus > 0) {
    ctx.setErrorCode(`CHAT_${errorStatus}`, errorMsg);
    return NextResponse.json({ error: errorMsg }, { status: errorStatus });
  }

  if (!updatedTrainee) {
    return NextResponse.json({ error: 'מתאמן לא נמצא' }, { status: 404 });
  }

  const chatSyncStamp = (await getTraineeChatSyncStampOnServer(targetTraineeId)).stamp;
  ctx.setActionName(`chat_${action}`);

  if (action === 'send' && !idempotentReplay && sentMessage) {
    runInBackground(
      notifyChatMessagePush({
        trainee: updatedTrainee,
        traineeId: targetTraineeId,
        senderId: session.id,
        senderName:
          session.role === 'trainee'
            ? updatedTrainee.name || session.name
            : session.name,
        senderRole: session.role,
        targetKind: parsedTarget.targetKind,
        date: parsedTarget.date,
        mealSlotId: parsedTarget.mealSlotId,
        presetId: parsedTarget.presetId,
        message: sentMessage,
        origin: request.nextUrl.origin,
      })
    );
  }

  if (action !== 'mark-read' && !idempotentReplay) {
    ctx.recordAudit({
      category: session.role === 'trainee' ? 'meal' : 'coach',
      action:
        action === 'send'
          ? 'chat_message_sent'
          : action === 'edit'
          ? 'chat_message_edited'
          : 'chat_message_deleted',
      targetTraineeId,
      metadata: {
        targetKind: parsedTarget.targetKind,
        ...(parsedTarget.date ? { date: parsedTarget.date } : {}),
        ...(parsedTarget.mealSlotId ? { mealSlotId: parsedTarget.mealSlotId } : {}),
        ...(parsedTarget.presetId ? { presetId: parsedTarget.presetId } : {}),
        photoCount: cleanPhotoUrls.length,
        quoteCount: quotedTargets?.length || 0,
      },
    });
  }

  return jsonWithPayloadKb({
    ok: true,
    ...(idempotentReplay ? { idempotentReplay: true } : {}),
    ...(noopRead ? { noop: true } : {}),
    targetKind: parsedTarget.targetKind,
    ...(parsedTarget.date ? { date: parsedTarget.date } : {}),
    ...(parsedTarget.mealSlotId ? { mealSlotId: parsedTarget.mealSlotId } : {}),
    ...(parsedTarget.presetId ? { presetId: parsedTarget.presetId } : {}),
    chat: resultChat,
    ...(resultReadState ? { chatReadState: resultReadState } : {}),
    chatSyncStamp,
    ...(promotedOptionText ? { promotedOptionText } : {}),
  });
});
