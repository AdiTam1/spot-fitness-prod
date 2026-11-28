import {
  CoachPushSubscriptionSettings,
  TraineeProfile,
} from '@/types/nutrition';
import { generateSecureId } from '@/lib/serverAuth';
import {
  canCoachAccessTrainee,
  getServerMetaAndCoachesState,
  updateServerMetaState,
} from '@/lib/serverStore';
import { dispatchPushToTargets } from '@/lib/pushDispatcher';
import {
  DetectedCoachAlertEvent,
  buildMealAlertEvent,
  detectTraineeActivityEvents,
} from '@/lib/coachAlertDetector';

export type { DetectedCoachAlertEvent };
export { buildMealAlertEvent, detectTraineeActivityEvents };

function canCoachIdAccessTrainee(
  coachId: string,
  trainee: TraineeProfile,
  coachesList: Array<{ id: string; email: string; name: string; status: 'active' | 'paused' }>
): boolean {
  if (coachId === 'coach-admin') return true;
  const coach = coachesList.find((c) => c.id === coachId);
  if (!coach || coach.status !== 'active') return false;
  return canCoachAccessTrainee(
    {
      id: coach.id,
      email: coach.email,
      name: coach.name,
      role: 'coach',
      status: coach.status,
    },
    trainee
  );
}

/**
 * שולח התראות Push מיידיות למאמנים שעוקבים אחרי המתאמן (ישירות או דרך קבוצה) וסימנו את סוגי ההזנות הללו
 */
export async function notifySubscribedCoachesForEvents(params: {
  trainee: TraineeProfile;
  events: DetectedCoachAlertEvent[];
  origin?: string;
}): Promise<void> {
  const { trainee, events, origin } = params;
  if (!events.length) return;

  const state = await getServerMetaAndCoachesState();
  const settingsMap = state.coachPushSettings || {};
  const entries = Object.entries(settingsMap);
  if (entries.length === 0) return;

  const deadTargetsByCoach = new Map<
    string,
    { deadFcm: string[]; deadWeb: string[] }
  >();

  await Promise.all(
    entries.map(async ([coachId, cfg]: [string, CoachPushSubscriptionSettings]) => {
      if (!cfg || cfg.enabled === false) return;

      const fcmCount = cfg.fcmTokens?.length || 0;
      const webCount = cfg.webPushSubscriptions?.length || 0;
      if (fcmCount + webCount === 0) return;

      if (!canCoachIdAccessTrainee(coachId, trainee, state.coaches)) return;

      const matchesTrainee = (cfg.traineeIds || []).includes(trainee.id);
      const matchesGroup = Boolean(
        trainee.groupId && (cfg.groupIds || []).includes(trainee.groupId)
      );
      if (!matchesTrainee && !matchesGroup) return;

      const matchingEvents = events.filter((ev) => cfg.events?.[ev.type] === true);
      if (matchingEvents.length === 0) return;

      const lead = matchingEvents[0];
      const title = `${lead.emoji} עדכון חדש מ-${trainee.name}`;
      const body = matchingEvents.map((e) => e.text).join(' • ');

      const res = await dispatchPushToTargets({
        fcmTokens: cfg.fcmTokens,
        webPushSubscriptions: cfg.webPushSubscriptions,
        message: {
          pushId: generateSecureId('calert'),
          title,
          body,
          kind: 'coach-alert',
          screen: 'inspector',
          traineeId: trainee.id,
          date: lead.date || undefined,
          origin,
        },
      }).catch(() => null);

      if (
        res &&
        (res.invalidFcmTokens.length > 0 || res.expiredWebEndpoints.length > 0)
      ) {
        deadTargetsByCoach.set(coachId, {
          deadFcm: res.invalidFcmTokens,
          deadWeb: res.expiredWebEndpoints,
        });
      }
    })
  );

  if (deadTargetsByCoach.size > 0) {
    await updateServerMetaState((prev) => {
      const nextMap: Record<string, CoachPushSubscriptionSettings> = {
        ...(prev.coachPushSettings || {}),
      };
      for (const [cid, dead] of Array.from(deadTargetsByCoach.entries())) {
        const cur = nextMap[cid];
        if (!cur) continue;
        const deadFcmSet = new Set(dead.deadFcm);
        const deadWebSet = new Set(dead.deadWeb);
        nextMap[cid] = {
          ...cur,
          fcmTokens: (cur.fcmTokens || []).filter((x) => !deadFcmSet.has(x.token)),
          webPushSubscriptions: (cur.webPushSubscriptions || []).filter(
            (x) => !deadWebSet.has(x.endpoint)
          ),
        };
      }
      return { ...prev, coachPushSettings: nextMap };
    }).catch(() => {});
  }
}
