import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest, NextResponse } from 'next/server';
import { GET as chatGet, POST as chatPost } from '../../app/api/chat/route';
import { POST as dataPost, GET as dataGet } from '../../app/api/data/route';
import { POST as coachAlertsPost } from '../../app/api/push/coach-alerts/route';
import { POST as signUploadPost } from '../../app/api/media/sign-upload/route';
import { notifyChatMessagePush } from '../chatPushNotifier';
import { shouldNotifyTraineeChatMessage } from '../pushDispatcher';
import { attachSessionCookie } from '../serverAuth';
import {
  getServerDbState,
  getSingleTraineeFromServer,
  sanitizeTraineeForRosterList,
  updateServerDbState,
} from '../serverStore';
import type {
  AuthSessionUser,
  CoachProfile,
  LoggedMealEntry,
  MealChatMessage,
  TraineeProfile,
} from '../../types/nutrition';

const TEST_DATE = new Date().toISOString().slice(0, 10);
const OLD_DATE = '2026-01-10';

const TRAINEE_USER: AuthSessionUser = {
  id: 'tr-chat-1',
  role: 'trainee',
  name: 'דני צ׳אט',
  email: 'chat-t1@spot.test',
  status: 'active',
};

const COACH_USER: AuthSessionUser = {
  id: 'coach-chat-1',
  role: 'coach',
  name: 'מאמן יובל',
  email: 'chat-c1@spot.test',
  status: 'active',
};

const OTHER_COACH_USER: AuthSessionUser = {
  id: 'coach-other-9',
  role: 'coach',
  name: 'מאמן זר',
  email: 'chat-other@spot.test',
  status: 'active',
};

function makeCookieHeader(user: AuthSessionUser): string {
  const res = attachSessionCookie(new NextResponse(), user);
  return res.cookies
    .getAll()
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

function makeAuthedRequest(
  path: string,
  method: 'GET' | 'POST',
  user?: AuthSessionUser,
  body?: Record<string, unknown>
): NextRequest {
  const headers: Record<string, string> = {
    origin: 'http://localhost:3000',
    host: 'localhost:3000',
  };
  if (user) {
    headers.cookie = makeCookieHeader(user);
  }
  if (body) {
    headers['content-type'] = 'application/json';
  }
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

function makeSeedTrainee(): TraineeProfile {
  const tpl = (id: string, dayType: 'workout' | 'rest') => ({
    id,
    name: dayType === 'workout' ? 'תפריט אימון' : 'תפריט מנוחה',
    description: '',
    dayType,
    tolerancePercent: 10,
    meals: [
      {
        id: 'lunch',
        name: 'צהריים',
        timeHint: '13:00',
        targets: { calories: 650, protein: 45, carbs: 70, fat: 18 },
      },
      {
        id: 'dinner',
        name: 'ערב',
        timeHint: '20:00',
        targets: { calories: 550, protein: 40, carbs: 50, fat: 15 },
      },
    ],
  });

  return {
    id: TRAINEE_USER.id,
    email: TRAINEE_USER.email,
    status: 'active',
    name: TRAINEE_USER.name,
    avatar: 'ד',
    phone: '0501112223',
    goal: 'חיטוב',
    currentWeight: 76,
    targetWeight: 71,
    tolerancePercent: 10,
    primaryCoachId: COACH_USER.id,
    sharedCoachIds: [],
    sessionVersion: 1,
    workoutTemplate: tpl('tpl-w', 'workout'),
    restTemplate: tpl('tpl-r', 'rest'),
    favoriteFoodIds: [],
    weightHistory: [{ date: TEST_DATE, weight: 76 }],
    savedMeals: [
      {
        id: 'preset-chat-1',
        title: 'שייק בוקר',
        items: [
          {
            id: 'pi-1',
            name: 'חלבון מי גבינה',
            unitLabel: 'סקופ',
            quantity: 1,
            grams: 30,
            macros: { calories: 120, protein: 24, carbs: 2, fat: 1.5 },
            source: 'manual',
          },
        ],
        totalCalories: 120,
        totalProtein: 24,
        totalCarbs: 2,
        totalFat: 1.5,
        isFavorite: false,
        isPinned: false,
        useCount: 0,
        createdAt: `${TEST_DATE}T08:00:00.000Z`,
        updatedAt: `${TEST_DATE}T08:00:00.000Z`,
      },
    ],
    logs: {
      [TEST_DATE]: {
        date: TEST_DATE,
        dayType: 'workout',
        waterCups: 4,
        waterGoal: 12,
        weightKg: 76,
        meals: {
          lunch: {
            mealSlotId: 'lunch',
            mealTime: '13:00',
            updatedAt: '13:05',
            items: [
              {
                id: 'item-chicken',
                name: 'קערת חזה עוף ואורז',
                unitLabel: 'מנה',
                quantity: 1,
                grams: 300,
                macros: { calories: 480, protein: 42, carbs: 50, fat: 8 },
                source: 'manual',
              },
            ],
          },
        },
      },
      [OLD_DATE]: {
        date: OLD_DATE,
        dayType: 'workout',
        waterCups: 5,
        waterGoal: 12,
        meals: {
          lunch: {
            mealSlotId: 'lunch',
            items: [],
            updatedAt: `${OLD_DATE}T14:00:00.000Z`,
            coachFeedback: 'שימי לב לחלבון ביום ישן',
            coachFeedbackAuthor: COACH_USER.name,
            coachFeedbackAt: '14:00',
            coachEditState: {
              unreadBanner: true,
              unreadBadges: false,
              lastCoachName: COACH_USER.name,
              lastCoachId: COACH_USER.id,
              lastEditedAt: `${OLD_DATE}T14:00:00.000Z`,
              summaryText: 'משוב מאמן',
            },
          },
          dinner: {
            mealSlotId: 'dinner',
            items: [],
            updatedAt: `${OLD_DATE}T20:00:00.000Z`,
            coachFeedback: 'משוב היסטורי ללא מצב אי-קריאה',
            coachFeedbackAuthor: COACH_USER.name,
            coachFeedbackAt: '20:00',
          },
        },
      },
    },
  };
}

let snapshotDb: Awaited<ReturnType<typeof getServerDbState>>;

describe('Phase 1 & 2 chat routes, push gating, and FOT bounds', () => {
  before(async () => {
    snapshotDb = await getServerDbState();
    const coachA: CoachProfile = {
      id: COACH_USER.id,
      email: COACH_USER.email,
      name: COACH_USER.name,
      avatar: 'מ',
      phone: '0500000001',
      status: 'active',
      inviteCode: 'TESTC1',
      sessionVersion: 1,
      createdAt: new Date().toISOString(),
    };
    const coachB: CoachProfile = {
      id: OTHER_COACH_USER.id,
      email: OTHER_COACH_USER.email,
      name: OTHER_COACH_USER.name,
      avatar: 'ז',
      phone: '0500000002',
      status: 'active',
      inviteCode: 'TESTC2',
      sessionVersion: 1,
      createdAt: new Date().toISOString(),
    };
    await updateServerDbState((prev) => ({
      ...prev,
      coaches: [
        ...prev.coaches.filter((c) => c.id !== coachA.id && c.id !== coachB.id),
        coachA,
        coachB,
      ],
      trainees: [
        ...prev.trainees.filter((t) => t.id !== TRAINEE_USER.id),
        makeSeedTrainee(),
      ],
      coachPushSettings: {
        ...(prev.coachPushSettings || {}),
        [COACH_USER.id]: {
          coachId: COACH_USER.id,
          enabled: true,
          chatAlertsEnabled: true,
          mutedChatTraineeIds: [],
          traineeIds: [TRAINEE_USER.id],
          groupIds: [],
          events: { meals: true, weight: true, workouts: true, water: false },
          webPushSubscriptions: [],
          updatedAt: new Date().toISOString(),
        },
      },
    }));
  });

  after(async () => {
    await updateServerDbState(() => snapshotDb);
  });

  it('rejects unauthenticated requests and unauthorized coaches', async () => {
    const unauthGet = await chatGet(
      makeAuthedRequest(
        `/api/chat?traineeId=${TRAINEE_USER.id}&targetKind=logged_meal&date=${TEST_DATE}&mealSlotId=lunch`,
        'GET'
      )
    );
    assert.equal(unauthGet.status, 401);

    const unauthPost = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', undefined, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'hello',
      })
    );
    assert.equal(unauthPost.status, 401);

    const otherCoachRes = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', OTHER_COACH_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'unauthorized',
      })
    );
    assert.equal(otherCoachRes.status, 403);
  });

  it('blocks Base64 photos and cross-trainee IDOR paths in chat & sign-upload', async () => {
    const base64Res = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', TRAINEE_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'הנה תמונה',
        photoUrls: ['data:image/jpeg;base64,/9j/4AAQSkZJRg=='],
      })
    );
    assert.equal(base64Res.status, 400);

    const idorPhotoRes = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', TRAINEE_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'idor',
        photoUrls: ['/api/media/view?path=trainees/someone-else/meal_chat/2026-12-05/a.webp'],
      })
    );
    assert.equal(idorPhotoRes.status, 400);

    const signBadTraineeRes = await signUploadPost(
      makeAuthedRequest('/api/media/sign-upload', 'POST', OTHER_COACH_USER, {
        kind: 'meal_chat',
        traineeId: TRAINEE_USER.id,
        contentType: 'image/webp',
      })
    );
    assert.equal(signBadTraineeRes.status, 403);

    const signOkRes = await signUploadPost(
      makeAuthedRequest('/api/media/sign-upload', 'POST', TRAINEE_USER, {
        kind: 'meal_chat',
        traineeId: TRAINEE_USER.id,
        contentType: 'image/webp',
      })
    );
    assert.ok(
      signOkRes.status === 200 || signOkRes.status === 503,
      `Expected 200 (configured) or 503 (storage unavailable), got ${signOkRes.status}`
    );
    const signJson = (await signOkRes.json()) as {
      ok?: boolean;
      fallbackToInline?: boolean;
    };
    assert.equal(signJson.fallbackToInline, false);
  });

  it('enforces 10 active photos per sender independently for trainee and coach and frees quota on delete', async () => {
    const makeUrl = (n: number) =>
      `/api/media/view?path=trainees/${TRAINEE_USER.id}/meal_chat/${TEST_DATE}/img-${n}.webp`;

    // Trainee uploads 5 photos twice -> 10 total
    const r1 = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', TRAINEE_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'באץ׳ 1',
        photoUrls: [1, 2, 3, 4, 5].map(makeUrl),
      })
    );
    assert.equal(r1.status, 200);

    const r2 = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', TRAINEE_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'באץ׳ 2',
        photoUrls: [6, 7, 8, 9, 10].map(makeUrl),
      })
    );
    assert.equal(r2.status, 200);
    const r2Json = (await r2.json()) as { chat: MealChatMessage[] };
    const secondMsgId = r2Json.chat[r2Json.chat.length - 1].id;

    // 11th photo for trainee must be rejected
    const r3 = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', TRAINEE_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'עוד תמונה',
        photoUrls: [makeUrl(11)],
      })
    );
    assert.equal(r3.status, 400);

    // Coach still has full independent 10-photo quota in same chat
    const coachRes = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', COACH_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'דוגמה מהמאמן',
        replyToMessageId: secondMsgId,
        photoUrls: [101, 102].map(makeUrl),
      })
    );
    assert.equal(coachRes.status, 200);

    // Author-only edit/delete check: coach cannot edit/delete trainee's message
    const badEdit = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', COACH_USER, {
        action: 'edit',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        messageId: secondMsgId,
        text: 'tampered',
      })
    );
    assert.equal(badEdit.status, 403);

    // Trainee deletes secondMsgId (which was replied to by coach -> soft delete) and frees 5 photo slots!
    const delRes = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', TRAINEE_USER, {
        action: 'delete',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        messageId: secondMsgId,
      })
    );
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { chat: MealChatMessage[] };
    const softDeleted = delJson.chat.find((m) => m.id === secondMsgId);
    assert.equal(softDeleted?.deleted, true);

    // Now trainee can send img 11 cleanly!
    const afterDelRes = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', TRAINEE_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        text: 'אחרי מחיקה',
        photoUrls: [makeUrl(11)],
      })
    );
    assert.equal(afterDelRes.status, 200);
  });

  it('serves minimal FOT payloads on POST /api/chat and ?since= notModified GET /api/chat', async () => {
    const postRes = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', TRAINEE_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'saved_preset',
        presetId: 'preset-chat-1',
        text: 'כמה מותר לאכול מהשייק?',
        clientMessageId: 'cid-preset-1',
      })
    );
    assert.equal(postRes.status, 200);
    const rawPostBody = await postRes.text();
    assert.ok(rawPostBody.length < 4096, `POST /api/chat too large: ${rawPostBody.length}B`);
    const postJson = JSON.parse(rawPostBody) as {
      ok: boolean;
      chatSyncStamp: string;
      trainee?: unknown;
    };
    assert.equal(postJson.ok, true);
    assert.equal(postJson.trainee, undefined);

    // Identical ?since= poll must return tiny notModified (~35B)
    const pollRes = await chatGet(
      makeAuthedRequest(
        `/api/chat?traineeId=${TRAINEE_USER.id}&targetKind=saved_preset&presetId=preset-chat-1&since=${encodeURIComponent(
          postJson.chatSyncStamp
        )}`,
        'GET',
        COACH_USER
      )
    );
    assert.equal(pollRes.status, 200);
    const rawPoll = await pollRes.text();
    assert.ok(rawPoll.length < 160, `?since= notModified too large: ${rawPoll.length}B`);
    const pollJson = JSON.parse(rawPoll) as { notModified?: boolean };
    assert.equal(pollJson.notModified, true);
  });

  it('strips heavy chat arrays in sanitizeTraineeForRosterList while keeping compact chatSummary', () => {
    const heavyMsgs: MealChatMessage[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `m-${idx}`,
      senderId: idx % 2 === 0 ? TRAINEE_USER.id : COACH_USER.id,
      senderName: idx % 2 === 0 ? TRAINEE_USER.name : COACH_USER.name,
      senderRole: idx % 2 === 0 ? 'trainee' : 'coach',
      text: `הודעת בדיקה מפורטת מספר ${idx} עם הרבה טקסט כדי לדמות שיחה אמיתית בין מתאמן למאמן`,
      photoUrls: [`/api/media/view?path=trainees/${TRAINEE_USER.id}/meal_chat/${TEST_DATE}/p${idx}.webp`],
      createdAt: `2026-12-05T10:0${idx}:00.000Z`,
    }));

    const logs: TraineeProfile['logs'] = {};
    for (let d = 1; d <= 50; d++) {
      const iso = `2026-10-${String(d).padStart(2, '0')}`;
      logs[iso] = {
        date: iso,
        dayType: 'workout',
        waterCups: 5,
        waterGoal: 12,
        meals: {
          lunch: {
            mealSlotId: 'lunch',
            items: [],
            updatedAt: `${iso}T12:00:00.000Z`,
            chat: heavyMsgs,
            chatReadState: { coachLastReadAt: '2026-12-05T10:00:00.000Z' },
          },
        },
      };
    }

    const heavyTrainee: TraineeProfile = {
      ...makeSeedTrainee(),
      logs,
    };

    const rawBytes = Buffer.byteLength(JSON.stringify(heavyTrainee), 'utf8');
    const rosterTrainee = sanitizeTraineeForRosterList(heavyTrainee);
    const rosterBytes = Buffer.byteLength(JSON.stringify(rosterTrainee), 'utf8');

    const sampleMeal = rosterTrainee.logs['2026-10-01'].meals.lunch as LoggedMealEntry;
    assert.equal(sampleMeal.chat, undefined);
    assert.equal(sampleMeal.chatReadState, undefined);
    assert.equal(sampleMeal.chatSummary?.count, 8);
    assert.ok(sampleMeal.chatSummary && sampleMeal.chatSummary.unreadForCoach > 0);
    assert.ok(rosterBytes < rawBytes * 0.45, `Roster not sufficiently slimmer: ${rosterBytes} vs ${rawBytes}`);
  });

  it('prevents chat overwrite via upsert-meal-slot and supports mark-notifications-read + coach mute', async () => {
    // Attempt trainee meal save injecting fake coachFeedback / chat
    const mealSaveRes = await dataPost(
      makeAuthedRequest('/api/data', 'POST', TRAINEE_USER, {
        action: 'upsert-meal-slot',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        meal: {
          mealSlotId: 'lunch',
          items: [
            {
              id: 'item-chicken',
              name: 'חזה עוף מעודכן',
              unitLabel: 'מנה',
              quantity: 1,
              grams: 250,
              macros: { calories: 380, protein: 40, carbs: 30, fat: 7 },
              source: 'manual',
            },
          ],
          chat: [
            {
              id: 'injected',
              senderId: COACH_USER.id,
              senderName: 'Fake Coach',
              senderRole: 'coach',
              text: 'Injected text',
              createdAt: new Date().toISOString(),
            },
          ],
        },
      })
    );
    assert.equal(mealSaveRes.status, 200);
    const savedTrainee = await getSingleTraineeFromServer(TRAINEE_USER.id);
    const serverLunchChat = savedTrainee?.logs?.[TEST_DATE]?.meals?.lunch?.chat || [];
    assert.ok(!serverLunchChat.some((m) => m.id === 'injected'));
    assert.ok(serverLunchChat.length >= 2);

    // Verify GET /api/data windowed exposes olderUnreadChatAlerts for OLD_DATE without including OLD_DATE log
    const traineeWindowGet = await dataGet(
      makeAuthedRequest(`/api/data?windowDays=14`, 'GET', TRAINEE_USER)
    );
    assert.equal(traineeWindowGet.status, 200);
    const windowJson = (await traineeWindowGet.json()) as {
      trainees: TraineeProfile[];
      olderUnreadChatAlerts?: { date: string; mealSlotId: string }[];
    };
    assert.equal(windowJson.trainees[0].logs[OLD_DATE], undefined);
    assert.ok(
      (windowJson.olderUnreadChatAlerts || []).some(
        (a) => a.date === OLD_DATE && a.mealSlotId === 'lunch'
      )
    );
    assert.ok(
      !(windowJson.olderUnreadChatAlerts || []).some(
        (a) => a.date === OLD_DATE && a.mealSlotId === 'dinner'
      )
    );

    // mark-notifications-read returns tiny payload & clears unread across chats/older alerts
    const markAllRes = await dataPost(
      makeAuthedRequest('/api/data', 'POST', TRAINEE_USER, {
        action: 'mark-notifications-read',
        includeChats: true,
      })
    );
    assert.equal(markAllRes.status, 200);
    const markAllRaw = await markAllRes.text();
    assert.ok(markAllRaw.length < 300, `mark-notifications-read too big: ${markAllRaw.length}B`);

    const afterMarkWindow = await dataGet(
      makeAuthedRequest(`/api/data?windowDays=14`, 'GET', TRAINEE_USER)
    );
    const afterMarkJson = (await afterMarkWindow.json()) as {
      olderUnreadChatAlerts?: unknown[];
    };
    assert.equal(afterMarkJson.olderUnreadChatAlerts?.length || 0, 0);

    // Coach mute toggle: mute trainee -> mutedChatTraineeIds includes TRAINEE_USER.id -> unmute clears
    const muteRes = await coachAlertsPost(
      makeAuthedRequest('/api/push/coach-alerts', 'POST', COACH_USER, {
        op: 'toggle-mute-chat-trainee',
        traineeId: TRAINEE_USER.id,
        muted: true,
      })
    );
    assert.equal(muteRes.status, 200);
    const muteJson = (await muteRes.json()) as {
      ok: boolean;
      coachPushSettings?: { mutedChatTraineeIds?: string[] };
      mutedChatTraineeIds?: string[];
    };
    const mutedList =
      muteJson.coachPushSettings?.mutedChatTraineeIds ||
      muteJson.mutedChatTraineeIds ||
      [];
    assert.ok(mutedList.includes(TRAINEE_USER.id));

    // notifyChatMessagePush when muted skips without attempting delivery (0 sent)
    const mutedPushRes = await notifyChatMessagePush({
      traineeId: TRAINEE_USER.id,
      senderId: TRAINEE_USER.id,
      senderName: TRAINEE_USER.name,
      senderRole: 'trainee',
      targetKind: 'logged_meal',
      date: TEST_DATE,
      mealSlotId: 'lunch',
      message: serverLunchChat[0],
    });
    assert.equal(mutedPushRes.sentCount, 0);

    // Trainee foreground 20s suppression check
    const recentFgTrainee: TraineeProfile = {
      ...makeSeedTrainee(),
      webPushSubscriptions: [
        {
          endpoint: 'https://push.example/sub1',
          keys: { p256dh: 'k1', auth: 'k2' },
          platform: 'web',
          deviceLabel: 'Chrome',
          updatedAt: new Date().toISOString(),
        },
      ],
      pushPreferences: { aiMealReady: true, coachMessages: true, coachMealChanges: true },
      lastForegroundState: {
        isInForeground: true,
        updatedAt: new Date(Date.now() - 5_000).toISOString(),
      },
    };
    assert.equal(shouldNotifyTraineeChatMessage(recentFgTrainee), false);

    const staleFgTrainee: TraineeProfile = {
      ...recentFgTrainee,
      lastForegroundState: {
        isInForeground: true,
        updatedAt: new Date(Date.now() - 25_000).toISOString(),
      },
    };
    assert.equal(shouldNotifyTraineeChatMessage(staleFgTrainee), true);

    // Scoped single-notification read marks only target chat without clearing unrelated unread threads
    const beforeDb = await getServerDbState();
    const beforeTrainee = beforeDb.trainees.find((t) => t.id === TRAINEE_USER.id);
    const beforeLunchRead =
      beforeTrainee?.logs[TEST_DATE]?.meals?.lunch?.chatReadState?.traineeLastReadAt;
    const beforePresetRead = beforeTrainee?.savedMeals?.find((p) => p.id === 'preset-chat-1')
      ?.chatReadState?.traineeLastReadAt;

    await new Promise((r) => setTimeout(r, 10));

    const sendRes1 = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', COACH_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'logged_meal',
        date: TEST_DATE,
        mealSlotId: 'lunch',
        clientMessageId: 'c-msg-scoped-1',
        text: 'הודעה ראשונה לסימון נקודתי',
        photoUrls: [],
      })
    );
    assert.equal(sendRes1.status, 200);

    const sendRes2 = await chatPost(
      makeAuthedRequest('/api/chat', 'POST', COACH_USER, {
        action: 'send',
        traineeId: TRAINEE_USER.id,
        targetKind: 'saved_preset',
        presetId: 'preset-chat-1',
        clientMessageId: 'c-msg-scoped-2',
        text: 'הודעה שניה שאמורה להישאר לא נקראה',
        photoUrls: [],
      })
    );
    assert.equal(sendRes2.status, 200);

    await new Promise((r) => setTimeout(r, 10));

    const scopedReadRes = await dataPost(
      makeAuthedRequest('/api/data', 'POST', TRAINEE_USER, {
        action: 'mark-notifications-read',
        chatKeys: [`meal:${TEST_DATE}:lunch`],
      })
    );
    assert.equal(scopedReadRes.status, 200);
    const scopedJson = (await scopedReadRes.json()) as {
      ok: boolean;
      updatedChatsCount: number;
    };
    assert.equal(scopedJson.ok, true);
    assert.equal(scopedJson.updatedChatsCount, 1);

    const afterDb = await getServerDbState();
    const afterTrainee = afterDb.trainees.find((t) => t.id === TRAINEE_USER.id);
    const afterLunch = afterTrainee?.logs[TEST_DATE]?.meals?.lunch;
    assert.ok(afterLunch?.chatReadState?.traineeLastReadAt);
    if (beforeLunchRead) {
      assert.notEqual(afterLunch.chatReadState.traineeLastReadAt, beforeLunchRead);
    }
    const afterPreset = afterTrainee?.savedMeals?.find((p) => p.id === 'preset-chat-1');
    assert.equal(afterPreset?.chatReadState?.traineeLastReadAt, beforePresetRead);
    assert.ok(
      (afterPreset?.chat ?? []).some(
        (m) => m.id && (!beforePresetRead || m.createdAt > beforePresetRead)
      )
    );
  });
});
