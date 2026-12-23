/**
 * Sends the catalog review notifications to the super admin's devices (phone FCM + browser web push), using the
 * push targets the admin registered in the coach push settings. Called by the per-minute coach-alerts cron.
 * The rules (digest / backlog >= 200) live in runCatalogReviewNotifications.
 */
import { dispatchPushToTargets } from '@/lib/pushDispatcher';
import { generateSecureId } from '@/lib/serverAuth';
import { getServerMetaAndCoachesState } from '@/lib/serverStore';
import { getReviewCounts, runCatalogReviewNotifications } from '@/lib/catalogVerified';

const ADMIN_COACH_ID = 'coach-admin';

export async function notifyAdminCatalogReview(now?: Date) {
  // Cheap exit first (one small RPC) so the per-minute cron does not load meta state when nothing is pending.
  const counts = await getReviewCounts();
  if (counts.total === 0) return { immediate: 0, digest: false, backlog: 0 };
  const state = await getServerMetaAndCoachesState();
  const cfg = state.coachPushSettings?.[ADMIN_COACH_ID];
  const hasTargets =
    Boolean(cfg) && cfg!.enabled !== false && ((cfg!.fcmTokens?.length || 0) + (cfg!.webPushSubscriptions?.length || 0) > 0);
  return runCatalogReviewNotifications({
    now,
    send: async (msg) => {
      // Without a device the items are still marked: the dashboard badge is the in-app inbox.
      if (!hasTargets) return;
      await dispatchPushToTargets({
        fcmTokens: cfg!.fcmTokens,
        webPushSubscriptions: cfg!.webPushSubscriptions,
        message: {
          pushId: generateSecureId('catrev'),
          title: msg.title,
          body: msg.body,
          kind: 'coach-alert',
          screen: 'inspector',
        },
      });
    },
  });
}
