import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendMealHistoryEntry,
  applyCoachDiffToMeal,
  buildCompactMealTimelineForAi,
  clearCoachEditBadgesOnMeal,
  computeMealItemChanges,
  computeShortPhotoHash,
  doesMealMatchHistorySnapshot,
  filterUnacceptedSuggestedExtras,
  mergeMealPhotoStore,
  resolveMealPhotos,
} from '../mealHistory';
import {
  AI_JOB_STALE_TIMEOUT_MS,
  isAiJobAwaitingClarification,
  normalizePendingAiJobs,
} from '../aiJobs';
import {
  AI_TRACE_CRASHED_CAP,
  AI_TRACE_HISTORY_CAP,
  pruneQueueInMemory,
} from '../aiTracePruning';
import {
  buildUserDiagnosticsSummary,
  measureTraineeHealthSnapshot,
} from '../telemetry/diagnosticsSummary';
import { shouldPersistApiLogToDb } from '../telemetry/filterRules';
import {
  buildTraineeUpdateDeltaPayload,
  extractGranularTraineeMutation,
  mergeHydratedTraineeFieldsForRoster,
  sanitizeTraineeForRosterList,
  serializeSyncTimestampRows,
  trimTraineeLogsToWindow,
} from '../traineeSanitize';
import {
  extractSelectedItemsForPreset,
  scaleCompositeDishByFactor,
} from '../compositeDishes';
import { evaluateTraineeAiTargetAuthorization } from '../traineeAccess';
import { classifyAiFailureReason } from '../telemetry/aiTelemetry';
import { sanitizeTelemetryMetadata } from '../telemetry/redact';
import { addDaysIso, diffDaysIso } from '../dateUtils';
import {
  applyPendingOutboxOverlayToTrainees,
  clearOfflineOutbox,
  discardDeadLetterOutboxItems,
  enqueueOfflineOutboxItem,
  flushOfflineOutbox,
  getOfflineOutboxItems,
  pruneOutboxItemsNotOwnedBy,
  retryDeadLetterOutboxItems,
} from '../offlineOutbox';
import { sanitizeTraineeForClient } from '../traineeSanitize';
import { detectTraineeActivityEvents } from '../coachAlertDetector';
import type {
  AiConversationTraceRecord,
  AuthSessionUser,
  LoggedFoodItem,
  LoggedMealEntry,
  PendingAiMealJob,
  TraineeProfile,
} from '@/types/nutrition';

function makeFood(
  id: string,
  name: string,
  grams: number,
  calories: number,
  protein = 10
): LoggedFoodItem {
  return {
    id,
    name,
    unitLabel: 'גרם',
    quantity: grams,
    grams,
    macros: { calories, protein, carbs: 20, fat: 5 },
    source: 'catalog',
  };
}

describe('mealHistory helpers', () => {
  it('deduplicates identical photo hashes and respects 20-entry cap while preserving active photos', () => {
    const initialStore: Record<string, string> = {};
    for (let i = 0; i < 19; i++) {
      const dataUrl = `data:image/webp;base64,OLD_${i}_${'x'.repeat(20)}`;
      initialStore[computeShortPhotoHash(dataUrl)] = dataUrl;
    }
    const newImgA = 'data:image/webp;base64,LABEL_MILKY_DATA_12345';
    const newImgB = 'data:image/webp;base64,PLATE_SALAD_DATA_98765';

    const res = mergeMealPhotoStore(initialStore, [
      { dataUrl: newImgA, angle: 'label', labelProductName: 'מילקי שוקולד' },
      { dataUrl: newImgA, angle: 'label', labelProductName: 'מילקי שוקולד' },
      { dataUrl: newImgB, angle: 'top-down' },
    ]);

    assert.equal(res.metas.length, 3);
    assert.equal(res.metas[0].hash, res.metas[1].hash);
    assert.equal(res.metas[0].labelProductName, 'מילקי שוקולד');
    assert.ok(Object.keys(res.photoStore).length <= 20);
    assert.equal(res.photoStore[res.metas[0].hash], newImgA);
    assert.equal(res.photoStore[res.metas[2].hash], newImgB);
  });

  it('records added/updated/removed changes and ignores no-op saves', () => {
    const egg = makeFood('egg-1', 'ביצה קשה', 60, 90, 7);
    const bread = makeFood('bread-1', 'לחם כוסמין', 70, 175, 6);
    const meal: LoggedMealEntry = {
      mealSlotId: 'breakfast',
      items: [egg, bread],
      mealTime: '08:30',
      updatedAt: '2026-11-26T08:30:00.000Z',
    };

    const noop = appendMealHistoryEntry(meal, [egg, bread], {
      kind: 'manual_edit',
      actorId: 't1',
      actorName: 'דני',
      actorRole: 'trainee',
      nextMealTime: '08:30',
    });
    assert.equal(noop.entry, null);

    const cheese = makeFood('cheese-1', 'קוטג׳ 5%', 100, 95, 11);
    const biggerEgg = makeFood('egg-1', 'ביצה קשה', 120, 180, 14);
    const edited = appendMealHistoryEntry(meal, [biggerEgg, cheese], {
      kind: 'manual_edit',
      actorId: 't1',
      actorName: 'דני',
      actorRole: 'trainee',
      nextMealTime: '08:30',
    });

    assert.ok(edited.entry);
    assert.equal(edited.entry!.deltaCalories, 180 + 95 - (90 + 175));
    assert.equal(edited.itemChanges.length, 3);
    const changes = computeMealItemChanges(meal.items, [biggerEgg, cheese]);
    assert.deepEqual(
      changes.map((c) => `${c.itemId}:${c.changeKind}`),
      ['egg-1:updated', 'cheese-1:added', 'bread-1:removed']
    );

    // שינוי שעה או מאקרו ללא שינוי בגרם/קלוריות מציג תמיד את ההבדל האמיתי ולא טקסט זהה
    const drinkOrig = makeFood('dr-1', 'משקה חלבון', 350, 221, 25.2);
    const drinkTimeChanged: LoggedFoodItem = { ...drinkOrig, itemTime: '08:15' };
    const subDiff = computeMealItemChanges([drinkOrig], [drinkTimeChanged]);
    assert.equal(subDiff.length, 1);
    assert.notEqual(subDiff[0].summary, subDiff[0].prevSummary);
    assert.ok(subDiff[0].summary.includes('08:15'));
  });

  it('applies coach diff badges, deleted item restore notices, and clears badges completely on clearCoachEditBadgesOnMeal', () => {
    const chicken = makeFood('chk-1', 'חזה עוף', 150, 240, 45);
    const rice = makeFood('ric-1', 'אורז לבן', 150, 195, 4);
    const prevMeal: LoggedMealEntry = {
      mealSlotId: 'lunch',
      items: [chicken, rice],
      updatedAt: '2026-11-26T11:30:00.000Z',
    };

    const updatedChicken = makeFood('chk-1', 'חזה עוף', 200, 320, 60);
    const tahini = makeFood('tah-1', 'טחינה גולמית', 15, 95, 3);

    const diff = applyCoachDiffToMeal({
      prevMeal,
      nextMeal: {
        mealSlotId: 'lunch',
        items: [updatedChicken, tahini],
        updatedAt: '2026-11-26T12:00:00.000Z',
      },
      coachId: 'coach-1',
      coachName: 'מאמן אדיר',
      nowIso: '2026-11-26T12:00:00.000Z',
    });

    assert.equal(diff.changed, true);
    assert.equal(diff.addedOrUpdatedCount, 2);
    assert.equal(diff.removedCount, 1);
    assert.equal(diff.meal.coachEditState?.unreadBanner, true);
    assert.equal(diff.meal.coachEditState?.unreadBadges, true);
    assert.equal(diff.meal.items[0].coachBadge, 'edited');
    assert.ok(diff.meal.items[0].coachPrevSummary?.includes('150g'));
    assert.equal(diff.meal.items[1].coachBadge, 'new');
    assert.equal(diff.meal.pendingCoachDeletedItems?.length, 1);
    assert.equal(diff.meal.pendingCoachDeletedItems?.[0].item.name, 'אורז לבן');
    assert.equal(
      diff.meal.pendingCoachDeletedItems?.[0].historyEventId,
      diff.meal.history?.[0].id
    );

    const cleared = clearCoachEditBadgesOnMeal(diff.meal);
    assert.equal(cleared.coachEditState?.unreadBadges, false);
    assert.equal(cleared.coachEditState?.unreadBanner, false);
    assert.equal(cleared.items[0].coachBadge, undefined);
    assert.equal(cleared.items[1].coachBadge, undefined);
  });

  it('builds compact meal timeline string with live snapshot and clarification metadata', () => {
    const timeline = buildCompactMealTimelineForAi({
      mealSlotId: 'snack',
      updatedAt: '2026-11-26T10:00:00.000Z',
      items: [makeFood('i1', 'חטיף חלבון', 60, 210, 20)],
      history: [
        {
          id: 'h1',
          timestamp: '2026-11-26T10:00:00.000Z',
          timeLabel: '10:00',
          kind: 'ai_clarify',
          actorId: 'u1',
          actorName: 'עמית',
          actorRole: 'trainee',
          summary: 'הושלם זיהוי תווית ערכים',
          deltaCalories: 210,
          aiDetail: {
            mode: 'clarify',
            photos: [
              { hash: 'abc', angle: 'label', labelProductName: 'חטיף חלבון AllIn' },
            ],
            clarificationAnswers: [
              {
                questionId: 'q1',
                selectedOption: 'אחר',
                isCustomOther: true,
                customProductName: 'חטיף חלבון AllIn',
                gramsOrPortionText: 'יחידה 60 גרם',
                answeredAt: '2026-11-26T10:00:30.000Z',
              },
            ],
          },
        },
      ],
    });

    assert.ok(timeline.includes('חטיף חלבון: 60g'));
    assert.ok(timeline.includes('תווית(חטיף חלבון AllIn)'));
    assert.ok(timeline.includes('יחידה 60 גרם'));
  });
});

describe('aiJobs normalization', () => {
  it('retains awaiting_clarification up to 24h while marking stale processing jobs as failed', () => {
    const now = Date.parse('2026-11-26T12:00:00.000Z');
    const clarifyRecent: PendingAiMealJob = {
      id: 'job-clarify',
      targetTraineeId: 't1',
      date: '2026-11-26',
      mealSlotId: 'lunch',
      mealSlotName: 'צהריים',
      mode: 'photo',
      status: 'awaiting_clarification',
      startedAt: new Date(now - 3 * 60 * 60 * 1000).toISOString(),
    };
    const clarifyExpired: PendingAiMealJob = {
      ...clarifyRecent,
      id: 'job-clarify-old',
      startedAt: new Date(now - 25 * 60 * 60 * 1000).toISOString(),
    };
    const staleProcessing: PendingAiMealJob = {
      ...clarifyRecent,
      id: 'job-stale',
      status: 'processing',
      startedAt: new Date(now - (AI_JOB_STALE_TIMEOUT_MS + 5000)).toISOString(),
    };

    const res = normalizePendingAiJobs(
      [clarifyRecent, clarifyExpired, staleProcessing],
      now
    );

    assert.equal(res.changed, true);
    assert.equal(res.jobs.length, 2);
    assert.equal(res.jobs[0].id, 'job-clarify');
    assert.equal(res.jobs[0].status, 'awaiting_clarification');
    assert.equal(isAiJobAwaitingClarification(res.jobs[0]), true);
    assert.equal(res.jobs[1].id, 'job-stale');
    assert.equal(res.jobs[1].status, 'failed');
  });
});

describe('aiTracePruning FIFO + Pin caps', () => {
  const makeTrace = (
    idx: number,
    queueType: 'history' | 'crashed',
    isSaved = false
  ): AiConversationTraceRecord => ({
    id: `${queueType}-${idx}`,
    createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, idx)).toISOString(),
    userId: 'u1',
    userName: 'טסט',
    userRole: 'trainee',
    mode: 'photo',
    queueType,
    isSaved,
    stepsTimeline: [],
  });

  it('keeps history cap at 250 by dropping oldest unsaved items and never deleting pinned items', () => {
    const pinnedOld = makeTrace(0, 'history', true);
    const rows: AiConversationTraceRecord[] = [pinnedOld];
    for (let i = 1; i <= 260; i++) {
      rows.push(makeTrace(i, 'history', false));
    }
    const crashedSample = makeTrace(1, 'crashed', false);
    rows.push(crashedSample);

    const pruned = pruneQueueInMemory(rows, 'history');
    const historyOut = pruned.filter((r) => r.queueType === 'history');
    const crashedOut = pruned.filter((r) => r.queueType === 'crashed');

    assert.equal(historyOut.length, AI_TRACE_HISTORY_CAP);
    assert.equal(crashedOut.length, 1);
    assert.ok(historyOut.some((r) => r.id === pinnedOld.id), 'pinned trace must survive pruning');
    assert.ok(!historyOut.some((r) => r.id === 'history-1'), 'oldest unpinned trace should drop');
    assert.ok(historyOut.some((r) => r.id === 'history-260'), 'newest trace must survive');
  });

  it('keeps crashed queue cap at 100 and counts pinned crashed traces in the cap', () => {
    const pinnedOldest = makeTrace(0, 'crashed', true);
    const rows: AiConversationTraceRecord[] = [pinnedOldest];
    for (let i = 1; i <= 115; i++) {
      rows.push(makeTrace(i, 'crashed', i === 5));
    }
    const pruned = pruneQueueInMemory(rows, 'crashed');
    const crashedOut = pruned.filter((r) => r.queueType === 'crashed');

    assert.equal(crashedOut.length, AI_TRACE_CRASHED_CAP);
    assert.ok(crashedOut.some((r) => r.id === 'crashed-0'));
    assert.ok(crashedOut.some((r) => r.id === 'crashed-5'));
    assert.ok(!crashedOut.some((r) => r.id === 'crashed-1'));
  });
});

describe('resolveMealPhotos & doesMealMatchHistorySnapshot', () => {
  it('resolves photos from photoDataUrls/photoDataUrl and falls back to photoMetas + photoStore', () => {
    const imgA = 'data:image/jpeg;base64,AAA111';
    const imgB = 'data:image/webp;base64,BBB222';
    const imgC = 'data:image/jpeg;base64,CCC333';
    const hashB = computeShortPhotoHash(imgB);
    const hashC = computeShortPhotoHash(imgC);

    const direct = resolveMealPhotos({
      photoDataUrl: imgA,
      photoDataUrls: ['data:image/png;base64,DEMO', imgA, imgB],
      photoStore: { [hashC]: imgC },
      photoMetas: [{ hash: hashC, angle: 'top-down' }],
    });
    assert.deepEqual(direct, [imgA, imgB], 'the store also holds photos that left the meal');
    assert.deepEqual(
      resolveMealPhotos({ photoDataUrls: [], photoStore: { [hashC]: imgC }, photoMetas: [{ hash: hashC, angle: 'label' }] }),
      [],
      'a meal whose photos were removed or moved shows none'
    );

    const fromStoreOnly = resolveMealPhotos({
      photoStore: { [hashC]: imgC, [hashB]: imgB },
      photoMetas: [
        { hash: hashB, angle: 'top-down' },
        { hash: hashC, angle: 'label' },
      ],
    });
    assert.deepEqual(fromStoreOnly, [imgB, imgC]);
  });

  it('hides rollback when meal matches snapshot even after manual revert with a new item id', () => {
    const chicken = makeFood('chk-1', 'חזה עוף', 150, 240, 45);
    const rice = makeFood('rice-1', 'אורז בסמטי', 120, 156, 3);
    const initialMeal: LoggedMealEntry = {
      mealSlotId: 'lunch',
      items: [chicken, rice],
      mealTime: '13:00',
      updatedAt: '2026-11-26T13:00:00.000Z',
    };

    const recorded = appendMealHistoryEntry(
      { ...initialMeal, items: [chicken] },
      [chicken, rice],
      {
        kind: 'manual_edit',
        actorId: 't1',
        actorName: 'דני',
        actorRole: 'trainee',
        nextMealTime: '13:00',
      }
    );
    assert.ok(recorded.entry);
    const snapEntry = recorded.entry!;

    // Current meal matches snapshot right after creation
    assert.equal(doesMealMatchHistorySnapshot(initialMeal, snapEntry), true);

    // Meal was edited later -> differs from snapshot, rollback should be offered
    const editedMeal: LoggedMealEntry = {
      ...initialMeal,
      items: [chicken, makeFood('rice-1', 'אורז בסמטי', 200, 260, 5)],
    };
    assert.equal(doesMealMatchHistorySnapshot(editedMeal, snapEntry), false);

    // Meal time alone differs -> differs from snapshot, rollback should be offered
    const timeEditedMeal: LoggedMealEntry = {
      ...initialMeal,
      mealTime: '14:15',
    };
    assert.equal(doesMealMatchHistorySnapshot(timeEditedMeal, snapEntry), false);

    // User manually deletes and re-adds rice with identical macros/grams -> new id, still matches!
    const manuallyRevertedMeal: LoggedMealEntry = {
      ...initialMeal,
      items: [makeFood('rice-new-id', 'אורז בסמטי', 120, 156, 3), chicken],
    };
    assert.equal(doesMealMatchHistorySnapshot(manuallyRevertedMeal, snapEntry), true);
  });
});

describe('telemetry diagnostics summary & persistence rules', () => {
  it('persists non-empty cookie auth rejections and heavy /api/data payloads while dropping anonymous noise', () => {
    assert.equal(
      shouldPersistApiLogToDb({
        requestId: 'r1',
        method: 'GET',
        routePattern: '/api/auth/heartbeat',
        statusCode: 401,
        durationMs: 120,
        errorCode: 'UNAUTHENTICATED_NO_COOKIE',
      }),
      false
    );

    assert.equal(
      shouldPersistApiLogToDb({
        requestId: 'r2',
        method: 'GET',
        routePattern: '/api/auth/heartbeat',
        statusCode: 401,
        durationMs: 140,
        errorCode: 'COOKIE_EXPIRED',
      }),
      true
    );

    assert.equal(
      shouldPersistApiLogToDb({
        requestId: 'r3',
        method: 'GET',
        routePattern: '/api/auth/session',
        actionName: 'session_rejected',
        statusCode: 200,
        durationMs: 95,
        errorCode: 'SESSION_REVOKED',
      }),
      true
    );

    assert.equal(
      shouldPersistApiLogToDb({
        requestId: 'r4',
        method: 'GET',
        routePattern: '/api/data',
        statusCode: 200,
        durationMs: 420,
        aiUsage: { diag: { payloadKB: 480 } },
      }),
      true
    );
  });

  it('aggregates startup cookie losses, heavy trainee payload, and slow food searches into findings & timeline', () => {
    const sampleTrainee = {
      id: 'trainee-diag-1',
      email: 'u@example.com',
      name: 'תמר',
      avatar: 'ת',
      phone: '050-0000000',
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      status: 'active' as const,
      sessionVersion: 1,
      goal: 'חיטוב',
      currentWeight: 60,
      targetWeight: 56,
      tolerancePercent: 10,
      workoutTemplate: { id: 'tpl1', name: 'A', description: '', dayType: 'workout' as const, tolerancePercent: 10, meals: [] },
      restTemplate: { id: 'tpl2', name: 'B', description: '', dayType: 'rest' as const, tolerancePercent: 10, meals: [] },
      favoriteFoodIds: [],
      weightHistory: [],
      logs: {
        '2026-11-25': {
          date: '2026-11-25',
          dayType: 'workout' as const,
          waterCups: 6,
          waterGoal: 10,
          meals: {
            breakfast: {
              mealSlotId: 'breakfast',
              items: [makeFood('i1', 'טוסט', 90, 250, 12)],
              photoDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(420_000),
              updatedAt: '2026-11-25T08:00:00.000Z',
            },
          },
        },
      },
    };

    const health = measureTraineeHealthSnapshot(sampleTrainee, {
      platform: 'android-apk',
      appVersionCode: 18,
      appVersionName: '1.0.18',
      webBuildId: 'build-1',
      updatedAt: '2026-11-26T20:00:00.000Z',
    });
    assert.ok(health.profileSizeKB >= 400);
    assert.equal(health.approxPhotosCount, 1);

    const summary = buildUserDiagnosticsSummary({
      actorFilter: sampleTrainee.id,
      traineeHealth: health,
      clientRows: [
        {
          id: 1,
          created_at: '2026-11-26T20:05:00.000Z',
          session_id: 's1',
          user_id: null,
          platform: 'android-apk',
          app_version_code: 18,
          event_type: 'client_error',
          event_name: 'session_lost_on_startup',
          details: {
            lastKnownUserId: sampleTrainee.id,
            diagCode: 'UNAUTHENTICATED_NO_COOKIE',
            priorAgeMin: 45,
          },
        },
        {
          id: 2,
          created_at: '2026-11-26T20:06:00.000Z',
          session_id: 's2',
          user_id: sampleTrainee.id,
          platform: 'android-apk',
          app_version_code: 18,
          event_type: 'client_error',
          event_name: 'food_search_trace',
          details: { mode: 'db', timedOut: true, clientMs: 12005, queryLen: 5 },
        },
      ],
      apiRows: [
        {
          id: 10,
          created_at: '2026-11-26T20:05:30.000Z',
          request_id: 'req-10',
          method: 'GET',
          route_pattern: '/api/data',
          status_code: 200,
          duration_ms: 2100,
          actor_id: sampleTrainee.id,
          platform: 'android-apk',
          ai_usage: { diag: { payloadKB: 415, authMs: 80, profileMs: 1900 } },
        },
      ],
      auditRows: [],
    });

    assert.equal(summary.disconnects.startupCookieLost, 1);
    assert.equal(summary.search.errorOrTimeoutCount, 1);
    assert.equal(summary.startup.maxDataKB, 415);
    assert.ok(summary.autoFindings.length >= 3);
    assert.equal(summary.timeline.length, 3);
  });
});

describe('sanitizeTraineeForRosterList payload trimming', () => {
  it('strips heavy meal photos, history, and job retry blobs without mutating source or losing dashboard metrics', () => {
    const bigPhoto = 'data:image/jpeg;base64,' + 'Z'.repeat(50_000);
    const savedThumb = 'data:image/jpeg;base64,SAVED_THUMB';
    const remotePhotoUrl = 'https://cdn.example.com/saved-meal.webp';
    const source: TraineeProfile = {
      id: 't-roster-1',
      email: 'roster@example.com',
      password: 'hashed-secret-value',
      status: 'active',
      phone: '050-0000000',
      name: 'רונית',
      avatar: 'ר',
      goal: 'חיטוב',
      currentWeight: 62,
      targetWeight: 58,
      tolerancePercent: 10,
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      workoutTemplate: { id: 'w1', name: 'יום אימון', description: '', dayType: 'workout', tolerancePercent: 10, meals: [] },
      restTemplate: { id: 'r1', name: 'יום מנוחה', description: '', dayType: 'rest', tolerancePercent: 10, meals: [] },
      favoriteFoodIds: ['f1'],
      weightHistory: [{ date: '2026-11-26', weight: 62 }],
      savedMeals: [
        {
          id: 'sm-1',
          title: 'ארוחה שמורה',
          items: [makeFood('i1', 'יוגורט', 150, 90, 12)],
          totalCalories: 90,
          totalProtein: 12,
          totalCarbs: 5,
          totalFat: 2,
          photoDataUrls: [savedThumb, bigPhoto],
          isFavorite: false,
          isPinned: false,
          useCount: 1,
          createdAt: '2026-11-26T10:00:00.000Z',
          updatedAt: '2026-11-26T10:00:00.000Z',
        },
        {
          id: 'sm-remote',
          title: 'ארוחה שמורה עם URL חיצוני',
          items: [makeFood('i2', 'שיבולת שועל', 60, 220, 8)],
          totalCalories: 220,
          totalProtein: 8,
          totalCarbs: 38,
          totalFat: 4,
          photoDataUrl: remotePhotoUrl,
          isFavorite: false,
          isPinned: false,
          useCount: 1,
          createdAt: '2026-11-26T10:00:00.000Z',
          updatedAt: '2026-11-26T10:00:00.000Z',
        },
      ],
      pendingAiJobs: [
        {
          id: 'job-1',
          targetTraineeId: 't-roster-1',
          date: '2026-11-26',
          mealSlotId: 'm1',
          mealSlotName: 'בוקר',
          mode: 'photo',
          status: 'processing',
          startedAt: new Date().toISOString(),
          photoDataUrls: [bigPhoto],
          retryPayload: {
            mode: 'photo',
            traineeId: 't-roster-1',
            date: '2026-11-26',
            mealSlotId: 'm1',
            failedAt: '2026-11-26T08:15:00.000Z',
            photos: [{ dataUrl: bigPhoto, angle: 'top-down' }],
          },
        },
      ],
      logs: {
        '2026-11-26': {
          date: '2026-11-26',
          dayType: 'workout',
          waterCups: 7,
          waterGoal: 10,
          sleepHours: 7.5,
          steps: 9400,
          meals: {
            m1: {
              mealSlotId: 'm1',
              items: [makeFood('f1', 'שייק חלבון', 300, 220, 28)],
              mealTime: '08:15',
              photoDataUrl: bigPhoto,
              photoDataUrls: [bigPhoto],
              photoStore: { h1: bigPhoto },
              photoMetas: [{ hash: 'h1', angle: 'top-down' }],
              coachFeedback: 'מעולה!',
              history: [
                {
                  id: 'hist-1',
                  timestamp: '2026-11-26T08:16:00.000Z',
                  timeLabel: '08:16',
                  kind: 'ai_analyze',
                  actorId: 't-roster-1',
                  actorName: 'רונית',
                  actorRole: 'trainee',
                  summary: 'זיהוי AI',
                  itemsSnapshot: [makeFood('f1', 'שייק חלבון', 300, 220, 28)],
                },
              ],
              updatedAt: '2026-11-26T08:16:00.000Z',
            },
          },
        },
      },
    };

    const slim = sanitizeTraineeForRosterList(source);

    // אבטחה ושמירה על ערכי דאשבורד
    assert.equal(slim.password, '');
    assert.equal(slim.logs['2026-11-26'].steps, 9400);
    assert.equal(slim.logs['2026-11-26'].waterCups, 7);
    const slimMeal = slim.logs['2026-11-26'].meals.m1;
    assert.equal(slimMeal.items.length, 1);
    assert.equal(slimMeal.mealTime, '08:15');
    assert.equal(slimMeal.coachFeedback, 'מעולה!');

    // השמטת שדות כבדים ברוסטר
    assert.equal(slimMeal.photoDataUrl, undefined);
    assert.equal(slimMeal.photoDataUrls, undefined);
    assert.equal(slimMeal.photoStore, undefined);
    assert.equal(slimMeal.photoMetas, undefined);
    assert.equal(slimMeal.history, undefined);
    assert.equal(slim.pendingAiJobs?.[0].photoDataUrls, undefined);
    assert.equal(slim.pendingAiJobs?.[0].retryPayload, undefined);

    // השמטת תמונות Base64 מ-savedMeals ברוסטר (משוחזר נקודתית כשנכנסים למתאמן) תוך שמירת קישורי HTTPS קצרים
    assert.equal(slim.savedMeals?.[0].photoDataUrl, undefined);
    assert.equal(slim.savedMeals?.[0].photoDataUrls, undefined);
    assert.equal(slim.savedMeals?.[1].photoDataUrl, remotePhotoUrl);

    // שמירה על תמונות hydrated כש-updatedAt תואם ברענון רקע
    const hydrated = {
      ...source,
      savedMeals: [
        { ...source.savedMeals![0], photoDataUrl: savedThumb },
        source.savedMeals![1],
      ],
    };
    const mergedRoster = mergeHydratedTraineeFieldsForRoster([slim], [hydrated]);
    assert.equal(mergedRoster[0].savedMeals?.[0].photoDataUrl, savedThumb);

    // אובייקט המקור לא נפגע במוטציה
    assert.equal(source.logs['2026-11-26'].meals.m1.photoDataUrl, bigPhoto);
    assert.ok(source.logs['2026-11-26'].meals.m1.photoStore?.h1);
    assert.equal(source.logs['2026-11-26'].meals.m1.history?.length, 1);
  });

  it('produces order-independent sync stamps and falls back cleanly if any updated_at is missing', () => {
    const a = serializeSyncTimestampRows([
      { id: 'b', updated_at: '2026-11-26T10:00:00Z' },
      { id: 'a', updated_at: '2026-11-26T09:00:00Z' },
    ]);
    const b = serializeSyncTimestampRows([
      { id: 'a', updated_at: '2026-11-26T09:00:00Z' },
      { id: 'b', updated_at: '2026-11-26T10:00:00Z' },
    ]);
    assert.equal(a, 'a:2026-11-26T09:00:00Z,b:2026-11-26T10:00:00Z');
    assert.equal(a, b);
    assert.equal(
      serializeSyncTimestampRows([
        { id: 'a', updated_at: '2026-11-26T09:00:00Z' },
        { id: 'b', updated_at: null },
      ]),
      null
    );
  });

  it('trims logs older than cutoff while preserving recent and protected dates without mutating source', () => {
    const dayStub = (date: string): TraineeProfile['logs'][string] => ({
      date,
      dayType: 'workout',
      waterCups: 5,
      waterGoal: 10,
      meals: {},
    });
    const base: TraineeProfile = {
      id: 't-win-1',
      email: 'win@example.com',
      name: 'דנה',
      avatar: 'ד',
      phone: '050-0000000',
      status: 'active',
      goal: 'חיטוב',
      currentWeight: 60,
      targetWeight: 56,
      tolerancePercent: 10,
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      workoutTemplate: { id: 'w1', name: 'A', description: '', dayType: 'workout', tolerancePercent: 10, meals: [] },
      restTemplate: { id: 'r1', name: 'B', description: '', dayType: 'rest', tolerancePercent: 10, meals: [] },
      favoriteFoodIds: [],
      weightHistory: [],
      logs: {
        '2026-10-01': dayStub('2026-10-01'),
        '2026-10-15': dayStub('2026-10-15'),
        '2026-11-12': dayStub('2026-11-12'),
        '2026-11-26': dayStub('2026-11-26'),
      },
    };

    const trimmed = trimTraineeLogsToWindow(base, '2026-11-12', ['2026-10-15']);
    assert.equal(trimmed.olderLogsInfo.hasOlderLogs, true);
    assert.equal(trimmed.olderLogsInfo.olderLogsCount, 1);
    assert.equal(trimmed.olderLogsInfo.cutoffDateIso, '2026-11-12');
    assert.deepEqual(Object.keys(trimmed.trainee.logs).sort(), [
      '2026-10-15',
      '2026-11-12',
      '2026-11-26',
    ]);
    // Source logs untouched
    assert.equal(Object.keys(base.logs).length, 4);

    const noOlder = trimTraineeLogsToWindow(base, '2026-09-01');
    assert.equal(noOlder.olderLogsInfo.hasOlderLogs, false);
    assert.equal(noOlder.olderLogsInfo.olderLogsCount, 0);
    assert.equal(noOlder.trainee, base);
  });
});

describe('filterUnacceptedSuggestedExtras', () => {
  it('filters extras already present in meal items by id, normalized name, or dismissed keys while keeping composite components', () => {
    const saladExtra: LoggedFoodItem = {
      ...makeFood('extra-salad', 'סלט ירקות עם תירס, אבוקדו וזיתים', 70, 67, 1.3),
      components: [
        makeFood('comp-lettuce', 'עלי חסה', 30, 5, 0.4),
        makeFood('comp-corn', 'תירס גרעינים', 20, 17, 0.6),
        makeFood('comp-avo', 'אבוקדו', 20, 45, 0.3),
      ],
    };
    const techinaExtra = makeFood('extra-techina', 'טחינה גולמית', 15, 90, 2.8);
    const breadItem = makeFood('bread-1', 'לחם אנגל חיטה מלאה', 75, 176, 7.9);

    // 1. Before adding: saladExtra (with components) and techinaExtra stay intact
    const initial = filterUnacceptedSuggestedExtras(
      [saladExtra, techinaExtra, { ...saladExtra, id: 'extra-salad-dup' }],
      [breadItem]
    );
    assert.equal(initial.length, 2);
    assert.equal(initial[0].components?.length, 3);

    // 2. After adding saladExtra (or matching normalized name with different id): salad disappears permanently
    const afterAddById = filterUnacceptedSuggestedExtras([saladExtra, techinaExtra], [
      breadItem,
      saladExtra,
    ]);
    assert.deepEqual(
      afterAddById.map((x) => x.id),
      ['extra-techina']
    );

    const afterAddByNormName = filterUnacceptedSuggestedExtras(
      [
        {
          ...saladExtra,
          id: 'new-server-id',
          name: '  סלט ירקות   עם תירס, אבוקדו וזיתים ',
        },
        techinaExtra,
      ],
      [breadItem, saladExtra]
    );
    assert.deepEqual(
      afterAddByNormName.map((x) => x.id),
      ['extra-techina']
    );

    // 3. Session dismissal keys filter out dismissed extras
    const afterDismiss = filterUnacceptedSuggestedExtras(
      [saladExtra, techinaExtra],
      [breadItem],
      new Set(['id:extra-techina'])
    );
    assert.deepEqual(
      afterDismiss.map((x) => x.id),
      ['extra-salad']
    );
  });
});

describe('scaleCompositeDishByFactor & extractSelectedItemsForPreset', () => {
  it('scales single flat items proportionally and extracts whole or partial selections cleanly', () => {
    const singleChicken = makeFood('chicken-1', 'שניצל מאמא עוף', 100, 220, 18);
    const scaled = scaleCompositeDishByFactor(singleChicken, 1.5);
    assert.equal(scaled.grams, 150);
    assert.equal(scaled.macros.calories, 330);
    assert.equal(scaled.macros.protein, 27);

    const compositeMeal: LoggedFoodItem = {
      ...makeFood('dish-1', 'חזה עוף ברוטב', 200, 300, 40),
      components: [
        makeFood('comp-1', 'חזה עוף', 150, 220, 38),
        makeFood('comp-2', 'רוטב צהוב', 50, 80, 2),
      ],
    };

    const pickedAll = extractSelectedItemsForPreset([compositeMeal, singleChicken], new Set(['dish-1']));
    assert.equal(pickedAll.length, 1);
    assert.equal(pickedAll[0].name, 'חזה עוף ברוטב');
    assert.equal(pickedAll[0].components?.length, 2);
    assert.notEqual(pickedAll[0].id, 'dish-1');

    const pickedSubOnly = extractSelectedItemsForPreset(
      [compositeMeal, singleChicken],
      new Set(['comp-1', 'chicken-1'])
    );
    assert.equal(pickedSubOnly.length, 2);
    assert.equal(pickedSubOnly[0].name, 'חזה עוף');
    assert.equal(pickedSubOnly[1].name, 'שניצל מאמא עוף');
  });
});

describe('evaluateTraineeAiTargetAuthorization & DB error classification', () => {
  const traineeSession: AuthSessionUser = {
    id: 'tr-1',
    email: 'tr1@spot.local',
    name: 'מתאמן 1',
    role: 'trainee',
    status: 'active',
    sv: 1,
  };
  const coachSession: AuthSessionUser = {
    id: 'coach-2',
    email: 'coach2@spot.local',
    name: 'מאמן 2',
    role: 'coach',
    status: 'active',
    sv: 1,
  };
  const adminSession: AuthSessionUser = {
    id: 'coach-admin',
    email: 'admin@spot.local',
    name: 'מנהל ראשי',
    role: 'admin',
    status: 'active',
    sv: 1,
  };

  it('authorizes trainee self-sync immediately without requiring a DB lookup', () => {
    const allowed = evaluateTraineeAiTargetAuthorization(traineeSession, 'tr-1');
    assert.equal(allowed.ok, true);
    if (allowed.ok) {
      assert.equal(allowed.skippedDbCheck, true);
    }

    const crossTrainee = evaluateTraineeAiTargetAuthorization(traineeSession, 'tr-2');
    assert.equal(crossTrainee.ok, false);
    if (!crossTrainee.ok) {
      assert.equal(crossTrainee.status, 403);
      assert.equal(crossTrainee.reasonCode, 'AUTH_OR_PERMISSION');
    }
  });

  it('returns 503 AUTH_DB_UNAVAILABLE (never 403) when Supabase lookup fails or times out', () => {
    const dbDown = evaluateTraineeAiTargetAuthorization(coachSession, 'tr-1', {
      found: false,
      dbUnavailable: true,
      dbError: 'statement timeout (57014)',
    });
    assert.equal(dbDown.ok, false);
    if (!dbDown.ok) {
      assert.equal(dbDown.status, 503);
      assert.equal(dbDown.reasonCode, 'AUTH_DB_UNAVAILABLE');
      assert.equal(classifyAiFailureReason(dbDown.error, dbDown.status).reasonCode, 'AUTH_DB_UNAVAILABLE');
    }

    const missingLookup = evaluateTraineeAiTargetAuthorization(coachSession, 'tr-1');
    assert.equal(missingLookup.ok, false);
    if (!missingLookup.ok) {
      assert.equal(missingLookup.status, 503);
      assert.equal(missingLookup.reasonCode, 'AUTH_DB_UNAVAILABLE');
    }
  });

  it('enforces coach/admin access strictly when lightweight DB lookup succeeds', () => {
    const notFound = evaluateTraineeAiTargetAuthorization(coachSession, 'tr-missing', {
      found: false,
    });
    assert.equal(notFound.ok, false);
    if (!notFound.ok) assert.equal(notFound.status, 403);

    const otherCoachTrainee = evaluateTraineeAiTargetAuthorization(coachSession, 'tr-1', {
      found: true,
      target: { id: 'tr-1', status: 'active', primaryCoachId: 'coach-other', sharedCoachIds: [] },
    });
    assert.equal(otherCoachTrainee.ok, false);
    if (!otherCoachTrainee.ok) assert.equal(otherCoachTrainee.status, 403);

    const sharedTrainee = evaluateTraineeAiTargetAuthorization(coachSession, 'tr-1', {
      found: true,
      target: { id: 'tr-1', status: 'active', primaryCoachId: 'coach-other', sharedCoachIds: ['coach-2'] },
    });
    assert.equal(sharedTrainee.ok, true);

    const adminAllowed = evaluateTraineeAiTargetAuthorization(adminSession, 'tr-1', {
      found: true,
      target: { id: 'tr-1', status: 'pending', primaryCoachId: 'coach-admin', sharedCoachIds: [] },
    });
    assert.equal(adminAllowed.ok, true);
  });
});

describe('buildTraineeUpdateDeltaPayload & save failure diagnostics', () => {
  it('sends only changed logs dates and changed fields while omitting heavy unchanged history', () => {
    const oldDay = {
      date: '2026-11-20',
      dayType: 'workout' as const,
      waterCups: 6,
      waterGoal: 10,
      meals: {
        m1: {
          mealSlotId: 'm1',
          items: [makeFood('old-1', 'תפוח', 150, 80, 0)],
          photoDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(20_000),
          updatedAt: '09:00',
        },
      },
    };
    const todayOld = {
      date: '2026-11-28',
      dayType: 'workout' as const,
      waterCups: 4,
      waterGoal: 10,
      meals: {},
    };
    const prev: TraineeProfile = {
      id: 't-delta-1',
      email: 'd@example.com',
      name: 'עדי',
      avatar: 'ע',
      phone: '050-1111111',
      status: 'active',
      goal: 'שמירה',
      currentWeight: 70,
      targetWeight: 70,
      tolerancePercent: 10,
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      workoutTemplate: { id: 'w1', name: 'A', description: '', dayType: 'workout', tolerancePercent: 10, meals: [] },
      restTemplate: { id: 'r1', name: 'B', description: '', dayType: 'rest', tolerancePercent: 10, meals: [] },
      favoriteFoodIds: ['f1'],
      weightHistory: [{ date: '2026-11-20', weight: 70 }],
      savedMeals: [
        {
          id: 'sm-1',
          title: 'ארוחה שמורה',
          items: [],
          totalCalories: 100,
          totalProtein: 10,
          totalCarbs: 10,
          totalFat: 2,
          photoDataUrl: 'data:image/jpeg;base64,' + 'B'.repeat(20_000),
          isFavorite: false,
          isPinned: false,
          useCount: 1,
          createdAt: '2026-11-20T09:00:00Z',
          updatedAt: '2026-11-20T09:00:00Z',
        },
      ],
      logs: {
        '2026-11-20': oldDay,
        '2026-11-28': todayOld,
      },
    };
    const next: TraineeProfile = {
      ...prev,
      logs: {
        ...prev.logs,
        '2026-11-28': {
          ...todayOld,
          meals: {
            lunch: {
              mealSlotId: 'lunch',
              items: [makeFood('new-1', 'חזה עוף', 150, 240, 45)],
              updatedAt: '12:15',
            },
          },
        },
      },
    };

    const delta = buildTraineeUpdateDeltaPayload(prev, next);
    assert.equal(delta.id, 't-delta-1');
    assert.deepEqual(Object.keys(delta.logs || {}), ['2026-11-28']);
    assert.equal(delta.savedMeals, undefined);
    assert.equal(delta.weightHistory, undefined);
    assert.equal(delta.favoriteFoodIds, undefined);
  });

  it('includes detailed HTTP status, payloadKB, meal slot, and food preview in save failure telemetry summary', () => {
    const summary = buildUserDiagnosticsSummary({
      actorFilter: 'coach-admin',
      traineeHealth: null,
      apiRows: [],
      auditRows: [],
      clientRows: [
        {
          id: 9001,
          created_at: '2026-11-28T10:08:20.000Z',
          session_id: 'sess-1',
          user_id: 'coach-admin',
          role: 'admin',
          platform: 'pwa-ios',
          event_type: 'client_error',
          event_name: 'trainee_save_failed',
          screen: 'coach_dashboard',
          details: {
            operation: 'save_meal',
            operationLabel: 'שמירת ארוחה',
            date: '2026-11-28',
            mealSlotId: 'lunch',
            mealSlotName: 'ארוחת צהריים',
            itemsCount: 2,
            itemNamesPreview: 'חזה עוף (240קק״ל), אורז לבן (190קק״ל)',
            httpStatus: 413,
            payloadKB: 5919,
            message: 'נפח הנתונים לשמירה חרג ממגבלת השרת (413)',
          },
        },
      ],
    });

    assert.ok(summary.autoFindings.some((f) => f.severity === 'high' && f.title.includes('כשלים בשמירת נתונים')));
    assert.equal(summary.timeline[0].severity, 'error');
    assert.ok(summary.timeline[0].title.includes('שמירת ארוחה'));
    assert.ok(summary.timeline[0].subtitle.includes('HTTP 413'));
    assert.ok(summary.timeline[0].subtitle.includes('5919 KB'));
    assert.ok(summary.timeline[0].subtitle.includes('ארוחת צהריים'));
    assert.ok(summary.timeline[0].subtitle.includes('חזה עוף'));
  });
});

describe('2026-11-28 hardening regressions (granular mutations, photo deletion, hydration, telemetry, dates, alerts)', () => {
  it('extracts ultra-slim patch-day-metrics for scalar day edits and upsert-meal-slot for single meal edits', () => {
    const sharedPhotoStore = { h1: 'data:image/jpeg;base64,' + 'A'.repeat(20_000) };
    const sharedHistory = [
      {
        id: 'ev-old',
        timestamp: '2026-11-28T08:00:00Z',
        timeLabel: '08:00',
        kind: 'manual_add' as const,
        actorId: 't1',
        actorName: 'עדי',
        actorRole: 'trainee' as const,
        summary: 'הוספה',
        itemsSnapshot: [makeFood('f1', 'ביצה', 60, 90, 7)],
        totalCalories: 90,
        totalProtein: 7,
      },
    ];
    const breakfastMeal: LoggedMealEntry = {
      mealSlotId: 'breakfast',
      items: [makeFood('f1', 'ביצה', 60, 90, 7)],
      photoStore: sharedPhotoStore,
      history: sharedHistory,
      updatedAt: '08:00',
    };
    const dayMeals = { breakfast: breakfastMeal };
    const baseTrainee: TraineeProfile = {
      id: 't-gran-1',
      email: 'g@example.com',
      name: 'גיא',
      avatar: 'ג',
      phone: '050-0000000',
      goal: 'שמירה',
      status: 'active',
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      currentWeight: 75,
      targetWeight: 74,
      tolerancePercent: 10,
      workoutTemplate: { id: 'tpl', name: 'A', description: '', dayType: 'workout', tolerancePercent: 10, meals: [] },
      restTemplate: { id: 'tpl2', name: 'B', description: '', dayType: 'rest', tolerancePercent: 10, meals: [] },
      favoriteFoodIds: [],
      weightHistory: [],
      logs: {
        '2026-11-28': {
          date: '2026-11-28',
          dayType: 'workout',
          waterCups: 3,
          waterGoal: 12,
          meals: dayMeals,
        },
      },
    };

    // 1. Scalar metric edit (water tap) -> patch-day-metrics (~150B, no meals!)
    const waterUpdated: TraineeProfile = {
      ...baseTrainee,
      logs: {
        ...baseTrainee.logs,
        '2026-11-28': {
          ...baseTrainee.logs['2026-11-28'],
          waterCups: 4,
        },
      },
    };
    const waterGranular = extractGranularTraineeMutation(baseTrainee, waterUpdated);
    assert.equal(waterGranular.kind, 'patch-day-metrics');
    if (waterGranular.kind === 'patch-day-metrics') {
      assert.equal(waterGranular.date, '2026-11-28');
      assert.deepEqual(waterGranular.patch, { waterCups: 4 });
    }

    // 2. Single meal edit -> upsert-meal-slot without duplicating unchanged photoStore/history
    const mealUpdated: TraineeProfile = {
      ...baseTrainee,
      logs: {
        ...baseTrainee.logs,
        '2026-11-28': {
          ...baseTrainee.logs['2026-11-28'],
          meals: {
            ...dayMeals,
            breakfast: {
              ...breakfastMeal,
              items: [makeFood('f1', 'ביצה', 60, 90, 7), makeFood('f2', 'אבוקדו', 50, 80, 1)],
              updatedAt: '09:00',
            },
          },
        },
      },
    };
    const mealGranular = extractGranularTraineeMutation(baseTrainee, mealUpdated);
    assert.equal(mealGranular.kind, 'upsert-meal-slot');
    if (mealGranular.kind === 'upsert-meal-slot') {
      assert.equal(mealGranular.mealSlotId, 'breakfast');
      assert.equal(mealGranular.meal.items.length, 2);
      assert.equal(mealGranular.meal.photoStore, undefined);
      assert.equal(mealGranular.meal.history, undefined);
    }

    // 3. Profile top-level edit -> falls back safely to full-delta
    const favUpdated: TraineeProfile = {
      ...baseTrainee,
      favoriteFoodIds: ['f1'],
    };
    const favGranular = extractGranularTraineeMutation(baseTrainee, favUpdated);
    assert.equal(favGranular.kind, 'full-delta');
  });

  it('prevents deleted meal photos from resurrecting in applyCoachDiffToMeal when photoDataUrls is explicitly empty', () => {
    const prevMeal: LoggedMealEntry = {
      mealSlotId: 'lunch',
      items: [makeFood('f1', 'סלט', 200, 180, 5)],
      photoDataUrl: '/api/media/view?path=trainees/t1/meal/old.jpg',
      photoDataUrls: ['/api/media/view?path=trainees/t1/meal/old.jpg'],
      updatedAt: '12:00',
    };
    const clearedNext: LoggedMealEntry = {
      mealSlotId: 'lunch',
      items: [makeFood('f1', 'סלט', 200, 180, 5)],
      photoDataUrl: undefined,
      photoDataUrls: [],
      updatedAt: '12:05',
    };
    const res = applyCoachDiffToMeal({
      prevMeal,
      nextMeal: clearedNext,
      coachId: 'coach-1',
      coachName: 'מאמן',
      nowIso: '2026-11-28T12:05:00.000Z',
    });
    assert.equal(res.meal.photoDataUrl, undefined);
    assert.deepEqual(res.meal.photoDataUrls, []);
  });

  it('preserves already-hydrated log photos and pendingAiJobs photos across roster poll merges', () => {
    const imgUrl = 'data:image/jpeg;base64,' + 'Z'.repeat(500);
    const hydratedLocal: TraineeProfile = {
      id: 't-hy-1',
      email: 'h@example.com',
      name: 'הילה',
      avatar: 'ה',
      phone: '',
      goal: 'חיטוב',
      status: 'active',
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      currentWeight: 62,
      targetWeight: 58,
      tolerancePercent: 10,
      workoutTemplate: { id: 'tpl', name: 'A', description: '', dayType: 'workout', tolerancePercent: 10, meals: [] },
      restTemplate: { id: 'tpl2', name: 'B', description: '', dayType: 'rest', tolerancePercent: 10, meals: [] },
      favoriteFoodIds: [],
      weightHistory: [],
      pendingAiJobs: [
        {
          id: 'job-1',
          targetTraineeId: 't-hy-1',
          date: '2026-11-28',
          mealSlotId: 'lunch',
          mealSlotName: 'צהריים',
          mode: 'photo',
          status: 'completed',
          startedAt: '2026-11-28T12:00:00Z',
          photoDataUrls: [imgUrl],
        },
      ],
      logs: {
        '2026-11-28': {
          date: '2026-11-28',
          dayType: 'workout',
          waterCups: 5,
          waterGoal: 12,
          meals: {
            lunch: {
              mealSlotId: 'lunch',
              items: [makeFood('f1', 'עוף', 150, 220, 40)],
              photoDataUrl: imgUrl,
              photoDataUrls: [imgUrl],
              photoStore: { abc: imgUrl },
              updatedAt: '12:00',
            },
          },
        },
      },
    };
    const slimFromRoster = sanitizeTraineeForRosterList(hydratedLocal);
    const merged = mergeHydratedTraineeFieldsForRoster([slimFromRoster], [hydratedLocal])[0];
    assert.equal(merged.logs['2026-11-28'].meals.lunch.photoDataUrl, imgUrl);
    assert.equal(merged.logs['2026-11-28'].meals.lunch.photoStore?.abc, imgUrl);
    assert.equal(merged.pendingAiJobs?.[0].photoDataUrls?.[0], imgUrl);
  });

  it('redacts base64 media/audio strings and preserves short diagnostic keys when metadata exceeds budget', () => {
    const meta = sanitizeTelemetryMetadata(
      {
        audioDataUrl: 'data:audio/webm;base64,AAAA1234',
        inlineNote: 'note data:audio/mp4;base64,BBBB5678 end',
        role: 'trainee',
        platform: 'pwa-ios',
        hugeField: 'x'.repeat(2000),
      },
      260
    );
    assert.equal(meta.audioDataUrl, '[REDACTED]');
    assert.equal(meta.role, 'trainee');
    assert.equal(meta.platform, 'pwa-ios');
    assert.equal(meta._truncated, true);
    assert.ok(String(meta.inlineNote).includes('[MEDIA_DATA_REDACTED]'));
  });

  it('does not triple-count startup data fetch duration across client and server telemetry rows', () => {
    const summary = buildUserDiagnosticsSummary({
      actorFilter: 'u1',
      traineeHealth: null,
      clientRows: [
        {
          id: 1,
          created_at: '2026-11-28T10:00:00Z',
          session_id: 's1',
          user_id: 'u1',
          event_type: 'perf',
          event_name: 'app_startup_profile',
          details: { totalReadyMs: 1200, sessionMs: 200, dataMs: 900, dataPayloadKB: 120 },
        },
        {
          id: 2,
          created_at: '2026-11-28T10:00:01Z',
          session_id: 's1',
          user_id: 'u1',
          event_type: 'perf',
          event_name: 'api_data_profile',
          details: { durationMs: 3000, payloadKB: 180 },
        },
      ],
      apiRows: [
        {
          id: 3,
          created_at: '2026-11-28T10:00:00Z',
          request_id: 'req-1',
          method: 'GET',
          route_pattern: '/api/data',
          status_code: 200,
          duration_ms: 300,
          ai_usage: { diag: { payloadKB: 120 } },
        },
      ],
      auditRows: [],
    });
    assert.equal(summary.startup.avgDataMs, 900);
    assert.equal(summary.startup.maxDataKB, 180);
  });

  it('handles DST/invalid dates safely in dateUtils and skips coach alerts on meal item deletion', () => {
    assert.equal(addDaysIso('2026-03-27', 3), '2026-03-30'); // Israel spring-forward weekend
    assert.equal(diffDaysIso('2026-10-27', '2026-10-24'), 3); // Israel fall-back weekend
    assert.match(addDaysIso('bad-date', 1), /^\d{4}-\d{2}-\d{2}$/);

    const itemA = makeFood('a', 'חזה עוף', 150, 240, 45);
    const itemB = makeFood('b', 'אורז', 150, 195, 4);
    const base: TraineeProfile = {
      id: 't-al-1',
      email: 'a@example.com',
      name: 'אבי',
      avatar: 'א',
      phone: '',
      goal: 'חיטוב',
      status: 'active',
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      currentWeight: 80,
      targetWeight: 75,
      tolerancePercent: 10,
      workoutTemplate: { id: 'tpl', name: 'A', description: '', dayType: 'workout', tolerancePercent: 10, meals: [] },
      restTemplate: { id: 'tpl2', name: 'B', description: '', dayType: 'rest', tolerancePercent: 10, meals: [] },
      favoriteFoodIds: [],
      weightHistory: [],
      logs: {
        '2026-11-28': {
          date: '2026-11-28',
          dayType: 'workout',
          waterCups: 1,
          waterGoal: 12,
          meals: {
            lunch: { mealSlotId: 'lunch', items: [itemA, itemB], updatedAt: '12:00' },
          },
        },
      },
    };
    const deletedOne: TraineeProfile = {
      ...base,
      logs: {
        '2026-11-28': {
          ...base.logs['2026-11-28'],
          waterCups: 2, // non-milestone water cup
          meals: {
            lunch: { mealSlotId: 'lunch', items: [itemA], updatedAt: '12:05' },
          },
        },
      },
    };
    const events = detectTraineeActivityEvents(base, deletedOne);
    assert.equal(events.length, 0);
  });
});

function createMockWindowForOutbox(online = true) {
  const lsStore = new Map<string, string>();
  const mockWin = {
    navigator: { onLine: online },
    localStorage: {
      getItem: (k: string) => (lsStore.has(k) ? lsStore.get(k)! : null),
      setItem: (k: string, v: string) => {
        lsStore.set(k, String(v));
      },
      removeItem: (k: string) => {
        lsStore.delete(k);
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return mockWin;
}

describe('offlineOutbox reliability, coalescing, auth isolation & recovery', () => {
  it('coalesces repeated same-lane patches/meals with fresh idempotency keys while isolating different actors', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = createMockWindowForOutbox(true);
    try {
      await clearOfflineOutbox();
      assert.equal(
        await enqueueOfflineOutboxItem({
          id: 'ob-water-1',
          actorUserId: 't-1',
          actorRole: 'trainee',
          traineeId: 't-1',
          date: '2026-11-28',
          action: 'patch-day-metrics',
          payload: { action: 'patch-day-metrics', traineeId: 't-1', date: '2026-11-28', patch: { waterCups: 3 } },
          label: 'מים',
        }),
        true
      );
      assert.equal(
        await enqueueOfflineOutboxItem({
          id: 'ob-water-2',
          actorUserId: 't-1',
          actorRole: 'trainee',
          traineeId: 't-1',
          date: '2026-11-28',
          action: 'patch-day-metrics',
          payload: {
            action: 'patch-day-metrics',
            traineeId: 't-1',
            date: '2026-11-28',
            patch: { waterCups: 4, sleepHours: 8 },
          },
          label: 'שינה',
        }),
        true
      );
      assert.equal(
        await enqueueOfflineOutboxItem({
          id: 'ob-meal-b1',
          actorUserId: 't-1',
          actorRole: 'trainee',
          traineeId: 't-1',
          date: '2026-11-28',
          mealSlotId: 'breakfast',
          action: 'upsert-meal-slot',
          payload: { action: 'upsert-meal-slot', traineeId: 't-1', date: '2026-11-28', mealSlotId: 'breakfast', meal: { mealSlotId: 'breakfast', items: [], updatedAt: '08:00' } },
        }),
        true
      );
      assert.equal(
        await enqueueOfflineOutboxItem({
          id: 'ob-meal-b2',
          actorUserId: 't-1',
          actorRole: 'trainee',
          traineeId: 't-1',
          date: '2026-11-28',
          mealSlotId: 'breakfast',
          action: 'upsert-meal-slot',
          payload: { action: 'upsert-meal-slot', traineeId: 't-1', date: '2026-11-28', mealSlotId: 'breakfast', meal: { mealSlotId: 'breakfast', items: [makeFood('x', 'ביצה', 100, 140, 12)], updatedAt: '08:05' } },
        }),
        true
      );
      assert.equal(
        await enqueueOfflineOutboxItem({
          id: 'ob-coach-1',
          actorUserId: 'coach-2',
          actorRole: 'coach',
          traineeId: 't-1',
          date: '2026-11-28',
          action: 'patch-day-metrics',
          payload: { action: 'patch-day-metrics', traineeId: 't-1', date: '2026-11-28', patch: { waterGoal: 14 } },
        }),
        true
      );

      const t1Items = await getOfflineOutboxItems({ actorUserId: 't-1' });
      assert.equal(t1Items.length, 2);
      const coalescedPatch = t1Items.find((i) => i.action === 'patch-day-metrics')!;
      assert.equal(coalescedPatch.id, 'ob-water-2');
      assert.deepEqual(coalescedPatch.payload.patch, { waterCups: 4, sleepHours: 8 });
      const coalescedMeal = t1Items.find((i) => i.action === 'upsert-meal-slot')!;
      assert.equal(coalescedMeal.id, 'ob-meal-b2');

      const pruned = await pruneOutboxItemsNotOwnedBy('t-1');
      assert.equal(pruned, 1);
      assert.equal((await getOfflineOutboxItems({ actorUserId: 'coach-2' })).length, 0);
      assert.equal((await getOfflineOutboxItems({ actorUserId: 't-1' })).length, 2);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  it('preserves queue on 401/network failure, retries 409 without blocking unrelated lanes, and supports dead-letter retry/discard', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = createMockWindowForOutbox(true);
    try {
      await clearOfflineOutbox();
      await enqueueOfflineOutboxItem({
        id: 'ob-409-b',
        actorUserId: 'u-1',
        actorRole: 'trainee',
        traineeId: 'u-1',
        date: '2026-11-28',
        mealSlotId: 'breakfast',
        action: 'upsert-meal-slot',
        payload: { action: 'upsert-meal-slot', traineeId: 'u-1', date: '2026-11-28', mealSlotId: 'breakfast', meal: { mealSlotId: 'breakfast', items: [], updatedAt: '09:00' } },
      });
      await enqueueOfflineOutboxItem({
        id: 'ob-ok-l',
        actorUserId: 'u-1',
        actorRole: 'trainee',
        traineeId: 'u-1',
        date: '2026-11-28',
        mealSlotId: 'lunch',
        action: 'upsert-meal-slot',
        payload: { action: 'upsert-meal-slot', traineeId: 'u-1', date: '2026-11-28', mealSlotId: 'lunch', meal: { mealSlotId: 'lunch', items: [], updatedAt: '12:00' } },
      });

      // Pass 1: breakfast returns 409 conflict (retryable), lunch succeeds without HOL blocking!
      const res1 = await flushOfflineOutbox({
        actorUserId: 'u-1',
        ignoreBackoff: true,
        fetchFn: (async (_url, init) => {
          const idem = (init?.headers as Record<string, string>)['X-Idempotency-Key'];
          if (idem === 'ob-409-b') {
            return new Response(JSON.stringify({ error: 'התנגשות זמנית' }), { status: 409 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(res1.synced, 1);
      assert.equal(res1.remaining, 1);
      assert.equal(res1.deadLetterCount, 0);

      // Network throw increments attempts without burning serverFailures budget
      await flushOfflineOutbox({
        actorUserId: 'u-1',
        ignoreBackoff: true,
        fetchFn: (async () => {
          throw new TypeError('Failed to fetch');
        }) as typeof fetch,
      });
      const afterNet = (await getOfflineOutboxItems({ actorUserId: 'u-1' }))[0];
      assert.equal(afterNet.attempts, 2);
      assert.equal(afterNet.serverFailures, 1);

      // 401 session expired preserves queued item cleanly
      let authCalled = false;
      const resAuth = await flushOfflineOutbox({
        actorUserId: 'u-1',
        ignoreBackoff: true,
        onAuthRejected: () => {
          authCalled = true;
        },
        fetchFn: (async () =>
          new Response(JSON.stringify({ code: 'SESSION_REVOKED', error: 'פג תוקף' }), {
            status: 401,
          })) as typeof fetch,
      });
      assert.equal(authCalled, true);
      assert.equal(resAuth.remaining, 1);

      // Remaining 5 server 409 failures move item into dead_letter (serverFailures === 6)
      for (let i = 0; i < 5; i++) {
        await flushOfflineOutbox({
          actorUserId: 'u-1',
          ignoreBackoff: true,
          fetchFn: (async () =>
            new Response(JSON.stringify({ error: 'CAS conflict' }), { status: 409 })) as typeof fetch,
        });
      }
      const afterDead = await getOfflineOutboxItems({ actorUserId: 'u-1', includeDeadLetter: true });
      assert.equal(afterDead.length, 1);
      assert.equal(afterDead[0].status, 'dead_letter');

      // Retry dead_letter assigns fresh idempotency key and succeeds
      const revived = await retryDeadLetterOutboxItems('u-1');
      assert.equal(revived, 1);
      const revivedItems = await getOfflineOutboxItems({ actorUserId: 'u-1', includeDeadLetter: false });
      assert.equal(revivedItems.length, 1);
      assert.notEqual(revivedItems[0].id, 'ob-409-b');

      // Permanent 403 date block removes item & sets reconcileNeeded
      let permRejected = false;
      const resPerm = await flushOfflineOutbox({
        actorUserId: 'u-1',
        ignoreBackoff: true,
        onPermanentReject: () => {
          permRejected = true;
        },
        fetchFn: (async () =>
          new Response(JSON.stringify({ error: 'תאריך נחסם' }), { status: 403 })) as typeof fetch,
      });
      assert.equal(permRejected, true);
      assert.equal(resPerm.reconcileNeeded, true);
      assert.equal((await getOfflineOutboxItems({ actorUserId: 'u-1', includeDeadLetter: true })).length, 0);

      // Explicit dead-letter discard works
      await enqueueOfflineOutboxItem({
        id: 'ob-dl-discard',
        actorUserId: 'u-1',
        actorRole: 'trainee',
        traineeId: 'u-1',
        date: '2026-11-28',
        action: 'patch-day-metrics',
        payload: { action: 'patch-day-metrics', traineeId: 'u-1', date: '2026-11-28', patch: { waterCups: 2 } },
      });
      for (let i = 0; i < 6; i++) {
        await flushOfflineOutbox({
          actorUserId: 'u-1',
          ignoreBackoff: true,
          fetchFn: (async () => new Response('err', { status: 500 })) as typeof fetch,
        });
      }
      assert.equal(await discardDeadLetterOutboxItems('u-1'), 1);
      assert.equal((await getOfflineOutboxItems({ actorUserId: 'u-1', includeDeadLetter: true })).length, 0);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  it('overlays pending outbox changes onto fetched trainee profiles and strips server recentIdempotencyKeys', () => {
    const serverTrainee: TraineeProfile = {
      id: 't-ov-1',
      email: 'ov@example.com',
      name: 'תמר',
      avatar: 'ת',
      phone: '',
      goal: 'חיטוב',
      status: 'active',
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      currentWeight: 60,
      targetWeight: 56,
      tolerancePercent: 10,
      workoutTemplate: { id: 'tpl', name: 'A', description: '', dayType: 'workout', tolerancePercent: 10, meals: [] },
      restTemplate: { id: 'tpl2', name: 'B', description: '', dayType: 'rest', tolerancePercent: 10, meals: [] },
      favoriteFoodIds: [],
      weightHistory: [],
      recentIdempotencyKeys: [{ key: 'u:patch-day-metrics:ob-1', action: 'patch-day-metrics', at: '2026-11-28T10:00:00Z' }],
      logs: {
        '2026-11-28': {
          date: '2026-11-28',
          dayType: 'workout',
          waterCups: 2,
          waterGoal: 12,
          meals: {},
        },
      },
    };

    const sanitized = sanitizeTraineeForClient(serverTrainee);
    assert.equal('recentIdempotencyKeys' in sanitized, false);

    const pendingItems = [
      {
        id: 'ob-1',
        actorUserId: 't-ov-1',
        actorRole: 'trainee' as const,
        traineeId: 't-ov-1',
        date: '2026-11-28',
        action: 'patch-day-metrics' as const,
        payload: { patch: { waterCups: 7, sleepHours: 8 } },
        queuedAt: 100,
        status: 'pending' as const,
        attempts: 0,
        serverFailures: 0,
      },
      {
        id: 'ob-dead-ignored',
        actorUserId: 't-ov-1',
        actorRole: 'trainee' as const,
        traineeId: 't-ov-1',
        date: '2026-11-28',
        action: 'patch-day-metrics' as const,
        payload: { patch: { waterCups: 99 } },
        queuedAt: 200,
        status: 'dead_letter' as const,
        attempts: 6,
        serverFailures: 6,
      },
    ];

    const overlaid = applyPendingOutboxOverlayToTrainees([sanitized], pendingItems, 't-ov-1');
    assert.equal(overlaid[0].logs['2026-11-28'].waterCups, 7);
    assert.equal(overlaid[0].logs['2026-11-28'].sleepHours, 8);
    assert.equal(sanitized.logs['2026-11-28'].waterCups, 2); // source untouched
  });
});
