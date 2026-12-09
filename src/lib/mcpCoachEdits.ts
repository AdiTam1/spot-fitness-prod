/**
 * Coach edits the trainee has not acknowledged yet. In the app a trainee who saves a stale copy of a meal the coach just
 * changed gets a conflict dialog instead of silently overwriting it. Agent writes always see fresh data, so the same
 * protection is a gate: changing or removing an item the coach changed (or restoring a whole meal that holds such items) is
 * refused with a dilemma the agent must put to the user. The agent resolves it afterwards with a signed, 30-minute
 * decision token (or mark_coach_edits_seen). The token cannot prove that the user decided; it makes the agent come back
 * after the dilemma instead of overriding blindly, and it stops working if the coach changes the meal again.
 */
import crypto from 'node:crypto';
import { signScopedBlob, verifyScopedBlob } from '@/lib/serverAuth';
import { fail, safeText, type DiaryFail } from '@/lib/mcpDiary';
import { markCoachMealEditsSeen } from '@/lib/mealHistory';
import type { LoggedFoodItem, LoggedMealEntry } from '@/types/nutrition';

const SCOPE = 'mcp-coach-edit';
const TTL_SECONDS = 30 * 60;

interface Flagged { item_id: string; name: string; change: string; before?: string; by?: string; at?: string; grams: number; calories: number }

function flaggedItems(items: LoggedFoodItem[] | undefined, only?: string): Flagged[] {
  const out: Flagged[] = [];
  const walk = (list: LoggedFoodItem[] | undefined, inTarget: boolean) => {
    for (const it of list || []) {
      const hit = inTarget || !only || it.id === only;
      if (hit && (it.coachBadge === 'new' || it.coachBadge === 'edited')) {
        out.push({
          item_id: it.id,
          name: safeText(it.name, 80),
          change: it.coachBadge === 'new' ? 'added by the coach' : 'edited by the coach',
          ...(it.coachPrevSummary ? { before: safeText(it.coachPrevSummary, 200) } : {}),
          ...(it.coachEditedBy ? { by: safeText(it.coachEditedBy, 40) } : {}),
          ...(it.coachEditedAt ? { at: it.coachEditedAt } : {}),
          grams: Math.round(Number(it.grams) || 0),
          calories: Math.round(Number(it.macros?.calories) || 0),
        });
      }
      if (it.components?.length) walk(it.components, hit);
    }
  };
  walk(items, false);
  return out;
}

/** What the coach changed and the trainee has not acknowledged. `itemId` limits it to one item (and its components). */
export function unseenCoachEdits(meal: LoggedMealEntry | undefined, itemId?: string) {
  if (!meal) return null;
  const items = flaggedItems(meal.items, itemId);
  const seenAt = meal.coachEditState?.removedSeenAt || '';
  const removed = itemId
    ? []
    : (meal.pendingCoachDeletedItems || [])
        .filter((x) => !seenAt || String(x.deletedAt || '') > seenAt)
        .map((x) => ({ name: safeText(x.item?.name, 80), by: safeText(x.coachName, 40), at: x.deletedAt }));
  if (items.length === 0 && removed.length === 0) return null;
  return { items, removed };
}

function stateSignature(date: string, slot: string, item: string, u: NonNullable<ReturnType<typeof unseenCoachEdits>>): string {
  const raw = JSON.stringify([date, slot, item, u.items.map((i) => [i.item_id, i.at, i.grams, i.calories]), u.removed.map((r) => [r.name, r.at])]);
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

export interface CoachEditGateInput {
  traineeId: string;
  date: string;
  slotId: string;
  meal: LoggedMealEntry | undefined;
  /** Omit for whole-meal operations (restore). */
  itemId?: string;
  token?: string;
  tool: string;
  requestSummary: string;
}

/** null = go ahead. `cleared` tells the caller to also mark the coach edits as seen (the user decided after seeing them). */
export function coachEditGate(p: CoachEditGateInput): { block: DiaryFail } | { cleared: boolean } {
  const u = unseenCoachEdits(p.meal, p.itemId);
  if (!u) return { cleared: false };
  const sig = stateSignature(p.date, p.slotId, p.itemId ?? '*', u);
  if (p.token) {
    const v = verifyScopedBlob<{ tr: string; sig: string }>(SCOPE, p.token);
    if (v && v.tr === p.traineeId && v.sig === sig) return { cleared: true };
  }
  const token = signScopedBlob(SCOPE, { tr: p.traineeId, sig }, TTL_SECONDS);
  const lines = [
    ...u.items.map((i) => `- ${i.name} (${i.grams} g, ${i.calories} kcal): ${i.change}${i.by ? ` by ${i.by}` : ''}${i.before ? `; before: ${i.before}` : ''}`),
    ...u.removed.map((r) => `- ${r.name}: removed by the coach${r.by ? ` (${r.by})` : ''}`),
  ];
  const message =
    `The coach changed this meal and the user has not seen it yet, so NOTHING was changed. Do not decide for the user: show them what the coach did and the options below, in their language, and wait for their answer.\n` +
    `Coach changes:\n${lines.join('\n')}\n` +
    `Your request: ${p.requestSummary}\n` +
    `Options for the user: (1) keep the coach's version: do nothing. (2) apply your change anyway: call ${p.tool} again with the same arguments plus coach_edit_decision_token="${token}". ` +
    `(3) something else they say (for example other grams): call ${p.tool} again with their values plus the same token. ` +
    `(4) they accept the coach's changes as they are: call mark_coach_edits_seen for this meal (needs the chat:write permission; otherwise ask them to open the meal in the app). ` +
    `Only use the token after the user has chosen (2) or (3).`;
  return {
    block: fail('COACH_EDIT_UNSEEN', message, {
      coach_changes: u.items,
      coach_removed_items: u.removed,
      your_request: p.requestSummary,
      options: [
        { id: 'keep_coach_version', description: "Keep the coach's version. Nothing to do." },
        { id: 'apply_my_change', description: `Call ${p.tool} again with the same arguments and coach_edit_decision_token.` },
        { id: 'something_else', description: `The user states another change: call ${p.tool} with their values and coach_edit_decision_token.` },
        { id: 'accept_coach_changes', description: 'Call mark_coach_edits_seen for this meal; the coach version stays.' },
      ],
      coach_edit_decision_token: token,
      token_valid_minutes: TTL_SECONDS / 60,
    }),
  };
}

/**
 * The user decided after seeing the coach's changes: same as opening the meal in the app (badges off, removals marked
 * seen). The restore cards for removed items stay, like in the app. The caller also dismisses the meal's coach alerts.
 */
export function acknowledgeCoachEdits(meal: LoggedMealEntry, nowIso: string = new Date().toISOString()): LoggedMealEntry {
  return markCoachMealEditsSeen(meal, nowIso);
}
