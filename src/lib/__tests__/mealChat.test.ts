import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDeleteToChatMessages,
  applyEditToChatMessages,
  buildMealChatSummary,
  buildQuotedTargetsFromSelectedIds,
  canSenderAddChatPhotos,
  computeOlderUnreadChatAlerts,
  countActiveChatPhotosBySender,
  countAllUnreadForCoach,
  DELETED_CHAT_MESSAGE_PLACEHOLDER,
  getEffectiveMealChat,
  getEffectivePresetChat,
  getMealChatSummary,
  getPresetChatSummary,
  materializeLegacyMealChatOnWrite,
  materializeLegacyPresetChatOnWrite,
  normalizeLegacyTimeToIso,
  MAX_CHAT_PREVIEW_LENGTH,
} from '../mealChat';
import type {
  LoggedFoodItem,
  LoggedMealEntry,
  MealChatMessage,
  SavedMealPreset,
  TraineeProfile,
} from '../../types/nutrition';

const makeDish = (
  id: string,
  name: string,
  grams: number,
  calories: number,
  components?: LoggedFoodItem[]
): LoggedFoodItem => ({
  id,
  name,
  unitLabel: 'מנה',
  quantity: 1,
  grams,
  macros: { calories, protein: 20, carbs: 15, fat: 5 },
  source: 'manual',
  ...(components ? { components } : {}),
});

const baseTrainee = (overrides: Partial<TraineeProfile> = {}): TraineeProfile => ({
  id: 'tr-1',
  email: 't@spot.test',
  status: 'active',
  name: 'דני מתאמן',
  avatar: 'ד',
  phone: '0500000000',
  goal: 'חיטוב',
  currentWeight: 75,
  targetWeight: 70,
  tolerancePercent: 10,
  primaryCoachId: 'coach-1',
  sharedCoachIds: ['coach-2'],
  workoutTemplate: {
    id: 'tpl-w',
    name: 'תפריט',
    description: '',
    dayType: 'workout',
    tolerancePercent: 10,
    meals: [
      { id: 'lunch', name: 'ארוחת צהריים', targets: { calories: 600, protein: 40, carbs: 60, fat: 20 } },
    ],
  },
  restTemplate: {
    id: 'tpl-r',
    name: 'מנוחה',
    description: '',
    dayType: 'rest',
    tolerancePercent: 10,
    meals: [],
  },
  favoriteFoodIds: [],
  weightHistory: [],
  logs: {},
  ...overrides,
});

describe('mealChat core helpers (Phase 0)', () => {
  it('normalizes legacy HH:MM strings in Israel timezone to deterministic UTC ISO timestamps', () => {
    const winterIso = normalizeLegacyTimeToIso('14:30', '2026-12-05');
    assert.equal(winterIso, '2026-12-05T12:30:00.000Z');

    const alreadyIso = normalizeLegacyTimeToIso('2026-12-05T15:10:00.000Z', '2026-12-05');
    assert.equal(alreadyIso, '2026-12-05T15:10:00.000Z');
  });

  it('migrates legacy coachFeedback seamlessly without resurrecting deleted chat or re-alerting read legacy feedback', () => {
    const unreadLegacyMeal: LoggedMealEntry = {
      mealSlotId: 'lunch',
      items: [],
      coachFeedback: 'להוסיף ירקות ליד העוף',
      coachFeedbackAuthor: 'מאמן איתי',
      coachFeedbackAt: '13:15',
      coachEditState: {
        unreadBanner: true,
        unreadBadges: true,
        lastCoachName: 'מאמן איתי',
        lastCoachId: 'coach-1',
        lastEditedAt: '2026-12-05T11:15:00.000Z',
        summaryText: 'משוב',
      },
      updatedAt: '13:00',
    };

    const effective = getEffectiveMealChat(unreadLegacyMeal, {
      date: '2026-12-05',
      trainee: baseTrainee(),
    });
    assert.equal(effective.length, 1);
    assert.equal(effective[0].id, 'legacy-feedback');
    assert.equal(effective[0].senderRole, 'coach');
    assert.equal(effective[0].senderName, 'מאמן איתי');

    const unreadSummary = getMealChatSummary(unreadLegacyMeal, {
      date: '2026-12-05',
      trainee: baseTrainee(),
    });
    assert.equal(unreadSummary?.unreadForTrainee, 1);
    assert.equal(unreadSummary?.unreadForCoach, 0);

    // Legacy feedback already viewed by trainee should not fire unread alerts after upgrade
    const alreadyViewedLegacyMeal: LoggedMealEntry = {
      ...unreadLegacyMeal,
      coachEditState: {
        ...unreadLegacyMeal.coachEditState!,
        unreadBanner: false,
        unreadBadges: false,
      },
    };
    const viewedSummary = getMealChatSummary(alreadyViewedLegacyMeal, {
      date: '2026-12-05',
      trainee: baseTrainee(),
    });
    assert.equal(viewedSummary?.unreadForTrainee, 0);

    // Legacy feedback without coachEditState (very old meals) or with cleared unreadBanner stays read
    const ancientLegacyNoState: LoggedMealEntry = {
      mealSlotId: 'lunch',
      items: [],
      coachFeedback: 'משוב ישן לפני עדכון ההתראות',
      coachFeedbackAuthor: 'מאמן איתי',
      coachFeedbackAt: '10:00',
      updatedAt: '10:05',
    };
    assert.equal(
      getMealChatSummary(ancientLegacyNoState, { date: '2026-12-05', trainee: baseTrainee() })
        ?.unreadForTrainee,
      0
    );

    const legacyBannerClearedBadgesLeft: LoggedMealEntry = {
      ...unreadLegacyMeal,
      coachEditState: {
        ...unreadLegacyMeal.coachEditState!,
        unreadBanner: false,
        unreadBadges: true,
      },
    };
    assert.equal(
      getMealChatSummary(legacyBannerClearedBadgesLeft, {
        date: '2026-12-05',
        trainee: baseTrainee(),
      })?.unreadForTrainee,
      0
    );

    // Explicit materialized empty chat array takes precedence over legacy coachFeedback
    const materialized = materializeLegacyMealChatOnWrite(alreadyViewedLegacyMeal, {
      date: '2026-12-05',
      trainee: baseTrainee(),
    });
    assert.equal(materialized.chat.length, 1);
    assert.equal(materialized.chatReadState?.traineeLastReadAt, materialized.chat[0].createdAt);

    const emptiedAfterDelete: LoggedMealEntry = {
      ...alreadyViewedLegacyMeal,
      chat: [],
    };
    assert.deepEqual(getEffectiveMealChat(emptiedAfterDelete), []);
  });

  it('migrates legacy SavedMealPreset coachQuestion (pending & answered) into chat + readState', () => {
    const pendingPreset: SavedMealPreset = {
      id: 'pre-1',
      title: 'קערת סלמון',
      items: [],
      totalCalories: 500,
      totalProtein: 35,
      totalCarbs: 40,
      totalFat: 20,
      isFavorite: true,
      isPinned: false,
      useCount: 1,
      createdAt: '2026-12-04T10:00:00.000Z',
      updatedAt: '2026-12-04T10:00:00.000Z',
      coachQuestion: {
        id: 'q-1',
        question: 'אפשר להחליף בטונה?',
        askedAt: '2026-12-04T10:05:00.000Z',
        status: 'pending',
      },
    };

    const pendingSummary = getPresetChatSummary(pendingPreset, baseTrainee());
    assert.equal(pendingSummary?.count, 1);
    assert.equal(pendingSummary?.unreadForCoach, 1);
    assert.equal(pendingSummary?.unreadForTrainee, 0);

    const answeredPreset: SavedMealPreset = {
      ...pendingPreset,
      coachQuestion: {
        ...pendingPreset.coachQuestion!,
        status: 'answered',
        reply: 'בוודאי, 120 גרם טונה במים',
        repliedAt: '2026-12-04T11:00:00.000Z',
        repliedBy: 'מאמן איתי',
        recommendedPromoted: true,
      },
    };
    const mat = materializeLegacyPresetChatOnWrite(answeredPreset, baseTrainee());
    assert.equal(mat.chat.length, 2);
    assert.equal(mat.chat[0].senderRole, 'trainee');
    assert.equal(mat.chat[1].senderRole, 'coach');
    assert.equal(mat.chat[1].promotedOptionText, 'קערת סלמון');
    const ansSummary = getPresetChatSummary(answeredPreset, baseTrainee());
    assert.equal(ansSummary?.unreadForCoach, 0);
    assert.equal(ansSummary?.unreadForTrainee, 1);
    assert.equal(getEffectivePresetChat({ ...answeredPreset, chat: [] }).length, 0);
  });

  it('builds compact quotedTargets across multiple dishes and nested child components', () => {
    const items: LoggedFoodItem[] = [
      makeDish('dish-a', 'צלחת בוקר', 300, 450, [
        makeDish('comp-a1', 'חביתה', 120, 210),
        makeDish('comp-a2', 'קוטג׳', 100, 98),
      ]),
      makeDish('dish-b', 'סלט קינואה', 250, 320, [
        makeDish('comp-b1', 'טחינה גולמית', 20, 130),
      ]),
      makeDish('flat-c', 'תפוח', 150, 78),
    ];

    // Cross-dish component selection + flat item, while selecting dish-a components without parent duplication
    const selected = new Set(['comp-a2', 'comp-b1', 'flat-c']);
    const targets = buildQuotedTargetsFromSelectedIds(items, selected);
    assert.equal(targets.length, 3);
    assert.deepEqual(targets[0], {
      itemId: 'dish-a',
      componentId: 'comp-a2',
      name: 'קוטג׳',
      parentDishName: 'צלחת בוקר',
      grams: 100,
      calories: 98,
      unitLabel: 'מנה',
    });
    assert.equal(targets[1].itemId, 'dish-b');
    assert.equal(targets[1].componentId, 'comp-b1');
    assert.equal(targets[1].parentDishName, 'סלט קינואה');
    assert.equal(targets[2].itemId, 'flat-c');
    assert.equal(targets[2].componentId, undefined);
    // Ensures compact FOT payload: no nested `components` or `per100g` copied into quote
    assert.equal('components' in targets[0], false);
  });

  it('enforces per-user 10 active photos quota per chat and releases quota on soft/hard delete', () => {
    const msgs: MealChatMessage[] = [
      {
        id: 'm1',
        senderId: 'tr-1',
        senderName: 'דני',
        senderRole: 'trainee',
        text: 'תמונה ראשונה',
        photoUrls: Array.from({ length: 8 }, (_, i) => `/api/media/view?path=trainees/tr-1/meal_chat/a/${i}.webp`),
        createdAt: '2026-12-05T10:00:00.000Z',
      },
      {
        id: 'm2',
        senderId: 'coach-1',
        senderName: 'איתי',
        senderRole: 'coach',
        text: 'מענה',
        photoUrls: ['/api/media/view?path=trainees/tr-1/meal_chat/c/1.webp'],
        replyToMessage: {
          messageId: 'm1',
          senderName: 'דני',
          senderRole: 'trainee',
          previewText: 'תמונה ראשונה',
        },
        createdAt: '2026-12-05T10:05:00.000Z',
      },
      {
        id: 'm3',
        senderId: 'tr-1',
        senderName: 'דני',
        senderRole: 'trainee',
        text: 'עוד שתי תמונות',
        photoUrls: [
          '/api/media/view?path=trainees/tr-1/meal_chat/a/8.webp',
          '/api/media/view?path=trainees/tr-1/meal_chat/a/9.webp',
        ],
        createdAt: '2026-12-05T10:06:00.000Z',
      },
    ];

    assert.equal(countActiveChatPhotosBySender(msgs, 'tr-1'), 10);
    assert.equal(countActiveChatPhotosBySender(msgs, 'coach-1'), 1);
    assert.equal(canSenderAddChatPhotos(msgs, 'tr-1', 1), false);
    assert.equal(canSenderAddChatPhotos(msgs, 'coach-1', 9), true);
    assert.equal(canSenderAddChatPhotos(msgs, 'coach-1', 10), false);

    // Author check: coach cannot delete trainee message
    const forbiddenDel = applyDeleteToChatMessages(msgs, 'm1', 'coach-1');
    assert.equal(forbiddenDel.ok, false);

    // Deleting m1 (which has reply m2) triggers soft delete and releases its 8 photo slots
    const softDel = applyDeleteToChatMessages(msgs, 'm1', 'tr-1');
    assert.equal(softDel.ok, true);
    if (softDel.ok) {
      assert.equal(softDel.mode, 'soft');
      const m1After = softDel.messages.find((m) => m.id === 'm1')!;
      assert.equal(m1After.deleted, true);
      assert.equal(m1After.text, '');
      assert.equal(m1After.photoUrls, undefined);
      assert.equal(countActiveChatPhotosBySender(softDel.messages, 'tr-1'), 2);
      assert.equal(canSenderAddChatPhotos(softDel.messages, 'tr-1', 8), true);
    }

    // Deleting m3 (no replies) triggers hard delete
    const hardDel = applyDeleteToChatMessages(msgs, 'm3', 'tr-1');
    assert.equal(hardDel.ok, true);
    if (hardDel.ok) {
      assert.equal(hardDel.mode, 'hard');
      assert.equal(hardDel.messages.length, 2);
      assert.equal(countActiveChatPhotosBySender(hardDel.messages, 'tr-1'), 8);
    }

    // Edit validation: author-only + editedAt + placeholder preview truncation
    const badEdit = applyEditToChatMessages({
      messages: msgs,
      messageId: 'm1',
      actorId: 'coach-1',
      text: 'ניסיון זיוף',
    });
    assert.equal(badEdit.ok, false);
    const okEdit = applyEditToChatMessages({
      messages: msgs,
      messageId: 'm1',
      actorId: 'tr-1',
      text: 'תמונה מעודכנת '.repeat(20),
      nowIso: '2026-12-05T10:10:00.000Z',
    });
    assert.equal(okEdit.ok, true);
    if (okEdit.ok) {
      assert.equal(okEdit.updatedMessage.editedAt, '2026-12-05T10:10:00.000Z');
      const sum = buildMealChatSummary(okEdit.messages);
      assert.ok((sum?.lastPreview?.length || 0) <= MAX_CHAT_PREVIEW_LENGTH);
    }
  });

  it('extracts thin olderUnreadChatAlerts only for trimmed historical days (< cutoff)', () => {
    const tr = baseTrainee({
      logs: {
        '2026-10-01': {
          date: '2026-10-01',
          dayType: 'workout',
          waterCups: 5,
          waterGoal: 12,
          meals: {
            lunch: {
              mealSlotId: 'lunch',
              items: [],
              updatedAt: '12:00',
              chat: [
                {
                  id: 'c-old',
                  senderId: 'coach-1',
                  senderName: 'מאמן איתי',
                  senderRole: 'coach',
                  text: 'מעולה, תמשיך ככה',
                  createdAt: '2026-10-01T14:00:00.000Z',
                },
              ],
            },
          },
        },
        '2026-12-04': {
          date: '2026-12-04',
          dayType: 'workout',
          waterCups: 5,
          waterGoal: 12,
          meals: {
            lunch: {
              mealSlotId: 'lunch',
              items: [],
              updatedAt: '12:00',
              chat: [
                {
                  id: 'c-new',
                  senderId: 'coach-1',
                  senderName: 'מאמן איתי',
                  senderRole: 'coach',
                  text: 'תוסיף עוד מים',
                  createdAt: '2026-12-04T14:00:00.000Z',
                },
              ],
            },
          },
        },
      },
    });

    const olderAlerts = computeOlderUnreadChatAlerts(tr, '2026-11-21', []);
    assert.equal(olderAlerts.length, 1);
    assert.equal(olderAlerts[0].date, '2026-10-01');
    assert.equal(olderAlerts[0].mealSlotName, 'ארוחת צהריים');
    assert.equal(olderAlerts[0].unreadCount, 1);

    // Preset + log combined coach unread counter works seamlessly
    const trWithTraineeMsg = baseTrainee({
      logs: {
        '2026-12-04': {
          date: '2026-12-04',
          dayType: 'workout',
          waterCups: 5,
          waterGoal: 12,
          meals: {
            lunch: {
              mealSlotId: 'lunch',
              items: [],
              updatedAt: '12:00',
              chat: [
                {
                  id: 'c1',
                  senderId: 'tr-1',
                  senderName: 'דני',
                  senderRole: 'trainee',
                  text: 'שאלה ביומן',
                  createdAt: '2026-12-04T14:00:00.000Z',
                },
              ],
            },
          },
        },
      },
      savedMeals: [
        {
          id: 'p1',
          title: 'ארוחת בוקר',
          items: [],
          totalCalories: 400,
          totalProtein: 30,
          totalCarbs: 35,
          totalFat: 10,
          isFavorite: true,
          isPinned: false,
          useCount: 1,
          createdAt: '2026-12-04T10:00:00.000Z',
          updatedAt: '2026-12-04T10:00:00.000Z',
          coachQuestion: {
            id: 'q1',
            question: 'שאלה בשמורה',
            askedAt: '2026-12-04T11:00:00.000Z',
            status: 'pending',
          },
        },
      ],
    });
    assert.deepEqual(countAllUnreadForCoach(trWithTraineeMsg), {
      totalUnread: 2,
      mealsUnread: 1,
      savedMealsUnread: 1,
    });
    assert.ok(DELETED_CHAT_MESSAGE_PLACEHOLDER.length > 0);
  });
});
