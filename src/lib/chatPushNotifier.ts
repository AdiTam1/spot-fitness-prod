import {
  buildMealChatThreadKey,
  formatChatMessagePreview,
} from '@/lib/mealChat';
import {
  dispatchPushToTargets,
  sendUnifiedPushToTrainee,
  shouldNotifyTraineeChatMessage,
  stripDeadPushTargetsFromTrainee,
} from '@/lib/pushDispatcher';
import {
  getServerMetaAndCoachesState,
  getSingleTraineeOutcomeFromServer,
  updateServerMetaState,
  updateTraineeAtomic,
} from '@/lib/serverStore';
import {
  CoachPushSubscriptionSettings,
  MealChatMessage,
  MealChatTargetKind,
  TraineeProfile,
  TraineePushHistoryEntry,
} from '@/types/nutrition';

export interface NotifyChatMessagePushParams {
  trainee?: TraineeProfile;
  traineeId: string;
  senderId: string;
  senderName: string;
  senderRole: 'trainee' | 'coach' | 'admin';
  targetKind: MealChatTargetKind;
  date?: string;
  mealSlotId?: string;
  mealLabel?: string;
  presetId?: string;
  presetName?: string;
  message: MealChatMessage;
  origin?: string;
}

export interface ChatPushNotifyResult {
  attempted: boolean;
  sentCount: number;
  skippedReason?: string;
}

function resolveThreadContextPrefix(params: NotifyChatMessagePushParams): string {
  if (params.targetKind === 'saved_preset') {
    return params.presetName ? `${params.presetName}: ` : 'ארוחה שמורה: ';
  }
  return params.mealLabel ? `${params.mealLabel}: ` : '';
}

function enrichContextLabels(
  trainee: TraineeProfile,
  params: NotifyChatMessagePushParams
): NotifyChatMessagePushParams {
  if (params.targetKind === 'saved_preset') {
    if (params.presetName) return params;
    const preset = (trainee.savedMeals || []).find((p) => p.id === params.presetId);
    return preset?.title ? { ...params, presetName: preset.title } : params;
  }
  if (params.mealLabel) return params;
  const meals = [
    ...(trainee.workoutTemplate?.meals || []),
    ...(trainee.restTemplate?.meals || []),
  ];
  const matched = meals.find((m) => m.id === params.mealSlotId);
  return matched?.name ? { ...params, mealLabel: matched.name } : params;
}

function isCoachAllowedToReceiveTraineeChatPush(
  settings: CoachPushSubscriptionSettings | undefined,
  traineeId: string
): settings is CoachPushSubscriptionSettings {
  if (!settings) return false;
  if (settings.enabled === false) return false;
  if (settings.chatAlertsEnabled === false) return false;
  if ((settings.mutedChatTraineeIds || []).includes(traineeId)) return false;
  return (
    (settings.webPushSubscriptions?.length || 0) > 0 ||
    (settings.fcmTokens?.length || 0) > 0
  );
}

export async function notifyChatMessagePush(
  rawParams: NotifyChatMessagePushParams
): Promise<ChatPushNotifyResult> {
  try {
    let trainee = rawParams.trainee;
    if (!trainee) {
      const outcome = await getSingleTraineeOutcomeFromServer(rawParams.traineeId);
      trainee = outcome.trainee || undefined;
    }
    if (!trainee || trainee.status !== 'active') {
      return { attempted: false, sentCount: 0, skippedReason: 'trainee_unavailable' };
    }

    const params = enrichContextLabels(trainee, rawParams);
    const contextPrefix = resolveThreadContextPrefix(params);
    const preview = formatChatMessagePreview(params.message, 120) || 'הודעה חדשה בצ׳אט';
    const body = `${contextPrefix}${preview}`.slice(0, 240);
    const screen: 'meal' | 'saved-meals' =
      params.targetKind === 'saved_preset' ? 'saved-meals' : 'meal';
    const threadKey = buildMealChatThreadKey(
      params.targetKind === 'saved_preset'
        ? { targetKind: 'saved_preset', presetId: params.presetId || '' }
        : {
            targetKind: 'logged_meal',
            date: params.date || '',
            mealSlotId: params.mealSlotId || '',
          }
    );

    if (params.senderRole === 'coach' || params.senderRole === 'admin') {
      if (!shouldNotifyTraineeChatMessage(trainee)) {
        return { attempted: false, sentCount: 0, skippedReason: 'trainee_suppressed' };
      }

      const pushId = `chat-${params.message.id}`;
      const title = params.senderName
        ? `הודעה חדשה מ${params.senderName}`
        : 'הודעה חדשה מהמאמן';

      const pushRes = await sendUnifiedPushToTrainee(trainee, {
        pushId,
        title,
        body,
        kind: 'coach',
        screen,
        mealSlotId: params.mealSlotId,
        traineeId: trainee.id,
        date: params.date,
        presetId: params.presetId,
        focusChat: true,
        origin: params.origin,
      });

      const hasDeadTargets =
        pushRes.invalidFcmTokens.length > 0 || pushRes.expiredWebEndpoints.length > 0;

      if (pushRes.sentCount > 0 || hasDeadTargets) {
        const nowIso = new Date().toISOString();
        const historyEntry: TraineePushHistoryEntry = {
          id: pushId,
          title,
          body,
          sentAt: nowIso,
          targetScreen: screen,
          ...(params.date ? { targetDate: params.date } : {}),
          ...(params.mealSlotId ? { targetMealSlotId: params.mealSlotId } : {}),
          ...(params.presetId ? { presetId: params.presetId } : {}),
          focusChat: true,
          sourceChatKey: threadKey,
        };

        await updateTraineeAtomic(trainee.id, (current) => {
          const cleaned = stripDeadPushTargetsFromTrainee(
            current,
            pushRes.invalidFcmTokens,
            pushRes.expiredWebEndpoints
          );
          if (pushRes.sentCount <= 0) {
            return cleaned;
          }
          const existingHistory = current.pushHistory || [];
          if (existingHistory.some((e) => e.id === pushId)) {
            return cleaned;
          }
          return {
            ...cleaned,
            pushHistory: [historyEntry, ...existingHistory].slice(0, 60),
          };
        });
      }

      return { attempted: true, sentCount: pushRes.sentCount };
    }

    // Trainee sent message -> notify assigned/shared coaches & active admin (unless muted)
    const metaState = await getServerMetaAndCoachesState();
    const coachesList = metaState.coaches || [];
    const coachById = new Map(coachesList.map((c) => [c.id, c]));

    const candidateCoachIds = new Set<string>();
    if (trainee.primaryCoachId) candidateCoachIds.add(trainee.primaryCoachId);
    for (const sharedId of trainee.sharedCoachIds || []) {
      if (sharedId) candidateCoachIds.add(sharedId);
    }
    candidateCoachIds.add('coach-admin');
    candidateCoachIds.delete(params.senderId);

    const settingsMap = metaState.coachPushSettings || {};
    const deadWebByCoach = new Map<string, Set<string>>();
    const deadFcmByCoach = new Map<string, Set<string>>();
    let totalSent = 0;

    await Promise.all(
      Array.from(candidateCoachIds).map(async (coachId) => {
        if (coachId !== 'coach-admin') {
          const coachRecord = coachById.get(coachId);
          if (coachRecord && coachRecord.status !== 'active') {
            return;
          }
        }
        const settings = settingsMap[coachId];
        if (!isCoachAllowedToReceiveTraineeChatPush(settings, trainee.id)) {
          return;
        }
        const pushId = `chat-${params.message.id}-${coachId}`;
        const pushRes = await dispatchPushToTargets({
          fcmTokens: settings.fcmTokens || [],
          webPushSubscriptions: settings.webPushSubscriptions || [],
          message: {
            pushId,
            title: `${trainee.name || 'מתאמן'} שלח/ה הודעה בצ׳אט`,
            body,
            kind: 'coach-alert',
            screen,
            traineeId: trainee.id,
            date: params.date,
            mealSlotId: params.mealSlotId,
            presetId: params.presetId,
            focusChat: true,
            origin: params.origin,
          },
        });
        totalSent += pushRes.sentCount;
        if (pushRes.expiredWebEndpoints.length > 0) {
          deadWebByCoach.set(coachId, new Set(pushRes.expiredWebEndpoints));
        }
        if (pushRes.invalidFcmTokens.length > 0) {
          deadFcmByCoach.set(coachId, new Set(pushRes.invalidFcmTokens));
        }
      })
    );

    if (deadWebByCoach.size > 0 || deadFcmByCoach.size > 0) {
      await updateServerMetaState((prev) => {
        const nextMap = { ...(prev.coachPushSettings || {}) };
        let modified = false;
        const touchedCoachIds = new Set<string>([
          ...deadWebByCoach.keys(),
          ...deadFcmByCoach.keys(),
        ]);
        for (const coachId of touchedCoachIds) {
          const existing = nextMap[coachId];
          if (!existing) continue;
          const deadWeb = deadWebByCoach.get(coachId);
          const deadFcm = deadFcmByCoach.get(coachId);
          const nextWeb = deadWeb
            ? (existing.webPushSubscriptions || []).filter(
                (s) => !deadWeb.has(s.endpoint)
              )
            : existing.webPushSubscriptions;
          const nextFcm = deadFcm
            ? (existing.fcmTokens || []).filter((t) => !deadFcm.has(t.token))
            : existing.fcmTokens;
          if (
            nextWeb?.length !== existing.webPushSubscriptions?.length ||
            nextFcm?.length !== existing.fcmTokens?.length
          ) {
            nextMap[coachId] = {
              ...existing,
              ...(nextWeb ? { webPushSubscriptions: nextWeb } : {}),
              ...(nextFcm ? { fcmTokens: nextFcm } : {}),
              updatedAt: new Date().toISOString(),
            };
            modified = true;
          }
        }
        return modified ? { ...prev, coachPushSettings: nextMap } : prev;
      });
    }

    return { attempted: true, sentCount: totalSent };
  } catch (err) {
    console.error('[chatPushNotifier] failed silently:', err);
    return { attempted: false, sentCount: 0, skippedReason: 'unexpected_error' };
  }
}
