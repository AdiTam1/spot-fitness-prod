import {
  LoggedFoodItem,
  LoggedMealEntry,
  MealChatMessage,
  MealChatMessageReply,
  MealChatQuotedTarget,
  MealChatReadState,
  MealChatSummary,
  MealChatTargetKind,
  OlderUnreadChatAlert,
  SavedMealPreset,
  TraineeProfile,
} from '@/types/nutrition';
import { displayAmountLabel } from '@/lib/compositeDishes';

export const MAX_CHAT_PHOTOS_PER_USER_PER_THREAD = 10;
export const MAX_CHAT_MESSAGE_LENGTH = 1200;
export const MAX_CHAT_MESSAGES_PER_THREAD = 200;
export const MAX_CHAT_QUOTED_TARGETS = 20;
export const MAX_CHAT_PREVIEW_LENGTH = 80;
export const DELETED_CHAT_MESSAGE_PLACEHOLDER = 'הודעה זו נמחקה';
export const LEGACY_NOTIFICATION_BASELINE_ISO = '2026-12-06T00:00:00.000Z';

const ISRAEL_TZ = 'Asia/Jerusalem';

function resolveSlotDisplayName(
  trainee: Pick<TraineeProfile, 'workoutTemplate' | 'restTemplate'> | undefined,
  mealSlotId: string
): string {
  const fromWorkout = (trainee?.workoutTemplate?.meals || []).find(
    (m) => m.id === mealSlotId
  )?.name;
  if (fromWorkout) return fromWorkout;
  const fromRest = (trainee?.restTemplate?.meals || []).find(
    (m) => m.id === mealSlotId
  )?.name;
  return fromRest || mealSlotId;
}

/**
 * Converts a legacy timestamp (ISO, HH:MM, or missing) into a deterministic ISO-8601 UTC string
 * so migrated feedback/question messages sort cleanly relative to new chat messages.
 */
export function normalizeLegacyTimeToIso(
  rawTime?: string,
  fallbackDateIso?: string
): string {
  const trimmed = typeof rawTime === 'string' ? rawTime.trim() : '';
  const validFallbackDate =
    fallbackDateIso && /^\d{4}-\d{2}-\d{2}$/.test(fallbackDateIso.trim())
      ? fallbackDateIso.trim()
      : '2026-01-01';

  if (trimmed) {
    if (trimmed.includes('-') && (trimmed.includes('T') || /^\d{4}-\d{2}-\d{2}/.test(trimmed))) {
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) {
        return new Date(parsed).toISOString();
      }
    }

    const hhmmMatch = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (hhmmMatch) {
      const [year, month, day] = validFallbackDate.split('-').map(Number);
      const hour = Math.min(23, Math.max(0, Number(hhmmMatch[1]) || 0));
      const minute = Math.min(59, Math.max(0, Number(hhmmMatch[2]) || 0));
      const second = Math.min(59, Math.max(0, Number(hhmmMatch[3] || 0) || 0));
      const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
      try {
        const parts = new Intl.DateTimeFormat('en-US', {
          timeZone: ISRAEL_TZ,
          hour12: false,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }).formatToParts(new Date(utcGuess));
        const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
        const ilHourRaw = Number(map.hour);
        const ilHour = ilHourRaw === 24 ? 0 : ilHourRaw;
        const ilAsUtc = Date.UTC(
          Number(map.year),
          Number(map.month) - 1,
          Number(map.day),
          ilHour,
          Number(map.minute),
          Number(map.second)
        );
        const offsetMs = ilAsUtc - utcGuess;
        return new Date(utcGuess - offsetMs).toISOString();
      } catch {
        return new Date(utcGuess).toISOString();
      }
    }

    const parsedFallback = Date.parse(trimmed);
    if (Number.isFinite(parsedFallback)) {
      return new Date(parsedFallback).toISOString();
    }
  }

  return `${validFallbackDate}T12:00:00.000Z`;
}

export function buildMealChatThreadKey(
  target:
    | { targetKind: 'logged_meal'; date: string; mealSlotId: string }
    | { targetKind: 'saved_preset'; presetId: string }
): string {
  if (target.targetKind === 'saved_preset') {
    return `preset:${target.presetId}`;
  }
  return `meal:${target.date}:${target.mealSlotId}`;
}

export function buildLegacyChatFromMeal(
  meal: LoggedMealEntry | undefined,
  opts?: {
    date?: string;
    trainee?: Pick<TraineeProfile, 'id' | 'name' | 'primaryCoachId'>;
  }
): MealChatMessage[] {
  if (!meal) return [];
  const legacyText = typeof meal.coachFeedback === 'string' ? meal.coachFeedback.trim() : '';
  if (!legacyText) return [];

  const createdAt = normalizeLegacyTimeToIso(
    meal.coachFeedbackAt || meal.coachEditState?.lastEditedAt || meal.updatedAt,
    opts?.date
  );
  const senderName =
    (typeof meal.coachFeedbackAuthor === 'string' && meal.coachFeedbackAuthor.trim()) ||
    meal.coachEditState?.lastCoachName ||
    'מאמן';
  const senderId =
    meal.coachEditState?.lastCoachId || opts?.trainee?.primaryCoachId || 'coach-legacy';

  return [
    {
      id: 'legacy-feedback',
      senderId,
      senderName,
      senderRole: 'coach',
      text: legacyText.slice(0, MAX_CHAT_MESSAGE_LENGTH),
      createdAt,
      legacySource: 'coach_feedback',
    },
  ];
}

export function getEffectiveMealChat(
  meal: LoggedMealEntry | undefined,
  opts?: {
    date?: string;
    trainee?: Pick<TraineeProfile, 'id' | 'name' | 'primaryCoachId'>;
  }
): MealChatMessage[] {
  if (!meal) return [];
  if (Array.isArray(meal.chat)) {
    return meal.chat;
  }
  return buildLegacyChatFromMeal(meal, opts);
}

export function getEffectiveMealChatReadState(
  meal: LoggedMealEntry | undefined,
  effectiveChat?: MealChatMessage[]
): MealChatReadState | undefined {
  if (!meal) return undefined;
  if (meal.chatReadState) return meal.chatReadState;

  if (!Array.isArray(meal.chat) && effectiveChat && effectiveChat.length > 0) {
    // Preserve prior read state when migrating legacy coachFeedback so already-viewed or
    // pre-notification-center feedback does not resurface as unread for existing trainees.
    if (!meal.coachEditState || !meal.coachEditState.unreadBanner) {
      return {
        traineeLastReadAt: effectiveChat[effectiveChat.length - 1].createdAt,
      };
    }
  }
  return undefined;
}

export function materializeLegacyMealChatOnWrite(
  meal: LoggedMealEntry | undefined,
  opts?: {
    date?: string;
    trainee?: Pick<TraineeProfile, 'id' | 'name' | 'primaryCoachId'>;
  }
): { chat: MealChatMessage[]; chatReadState?: MealChatReadState } {
  if (!meal) return { chat: [] };
  if (Array.isArray(meal.chat)) {
    return {
      chat: [...meal.chat],
      chatReadState: meal.chatReadState ? { ...meal.chatReadState } : undefined,
    };
  }
  const legacyChat = buildLegacyChatFromMeal(meal, opts);
  const readState = getEffectiveMealChatReadState(meal, legacyChat);
  return {
    chat: legacyChat,
    ...(readState ? { chatReadState: { ...readState } } : {}),
  };
}

export function buildLegacyChatFromPreset(
  preset: SavedMealPreset | undefined,
  trainee?: Pick<TraineeProfile, 'id' | 'name' | 'primaryCoachId'>
): MealChatMessage[] {
  if (!preset || !preset.coachQuestion) return [];
  const q = preset.coachQuestion;
  const fallbackDate = (q.askedAt || preset.createdAt || '').slice(0, 10);
  const out: MealChatMessage[] = [];

  const qText = typeof q.question === 'string' ? q.question.trim() : '';
  let questionIso = '';
  if (qText) {
    questionIso = normalizeLegacyTimeToIso(q.askedAt, fallbackDate);
    out.push({
      id: `legacy-q-${q.id || preset.id}`,
      senderId: trainee?.id || 'trainee',
      senderName: trainee?.name || 'מתאמן',
      senderRole: 'trainee',
      text: qText.slice(0, MAX_CHAT_MESSAGE_LENGTH),
      createdAt: questionIso,
      legacySource: 'coach_question',
    });
  }

  const rText = typeof q.reply === 'string' ? q.reply.trim() : '';
  if (rText) {
    let replyIso = normalizeLegacyTimeToIso(
      q.repliedAt || preset.updatedAt,
      (q.repliedAt || preset.updatedAt || fallbackDate).slice(0, 10)
    );
    if (questionIso && replyIso < questionIso) {
      const bumpedMs = Date.parse(questionIso) + 1;
      replyIso = Number.isFinite(bumpedMs) ? new Date(bumpedMs).toISOString() : questionIso;
    }
    out.push({
      id: `legacy-qr-${q.id || preset.id}`,
      senderId: trainee?.primaryCoachId || 'coach-legacy',
      senderName: (typeof q.repliedBy === 'string' && q.repliedBy.trim()) || 'מאמן',
      senderRole: 'coach',
      text: rText.slice(0, MAX_CHAT_MESSAGE_LENGTH),
      createdAt: replyIso,
      ...(q.recommendedPromoted ? { promotedOptionText: preset.title } : {}),
      legacySource: 'coach_question_reply',
    });
  }

  return out;
}

export function getEffectivePresetChat(
  preset: SavedMealPreset | undefined,
  trainee?: Pick<TraineeProfile, 'id' | 'name' | 'primaryCoachId'>
): MealChatMessage[] {
  if (!preset) return [];
  if (Array.isArray(preset.chat)) {
    return preset.chat;
  }
  return buildLegacyChatFromPreset(preset, trainee);
}

export function getEffectivePresetChatReadState(
  preset: SavedMealPreset | undefined,
  effectiveChat?: MealChatMessage[]
): MealChatReadState | undefined {
  if (!preset) return undefined;
  if (preset.chatReadState) return preset.chatReadState;

  if (!Array.isArray(preset.chat) && preset.coachQuestion) {
    if (preset.coachQuestion.status === 'answered') {
      const fallbackDate = (preset.coachQuestion.repliedAt || preset.updatedAt || '').slice(0, 10);
      const answeredAt = normalizeLegacyTimeToIso(
        preset.coachQuestion.repliedAt || effectiveChat?.[effectiveChat.length - 1]?.createdAt,
        fallbackDate
      );
      return {
        coachLastReadAt: answeredAt,
      };
    }
  }
  return undefined;
}

export function materializeLegacyPresetChatOnWrite(
  preset: SavedMealPreset | undefined,
  trainee?: Pick<TraineeProfile, 'id' | 'name' | 'primaryCoachId'>
): { chat: MealChatMessage[]; chatReadState?: MealChatReadState } {
  if (!preset) return { chat: [] };
  if (Array.isArray(preset.chat)) {
    return {
      chat: [...preset.chat],
      chatReadState: preset.chatReadState ? { ...preset.chatReadState } : undefined,
    };
  }
  const legacyChat = buildLegacyChatFromPreset(preset, trainee);
  const readState = getEffectivePresetChatReadState(preset, legacyChat);
  return {
    chat: legacyChat,
    ...(readState ? { chatReadState: { ...readState } } : {}),
  };
}

export function formatChatMessagePreview(
  msg: Pick<MealChatMessage, 'text' | 'photoUrls' | 'quotedTargets' | 'deleted'>,
  maxLen = MAX_CHAT_PREVIEW_LENGTH
): string {
  if (msg.deleted) return DELETED_CHAT_MESSAGE_PLACEHOLDER;
  const trimmed = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (trimmed) {
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
  }
  const photoCount = Array.isArray(msg.photoUrls) ? msg.photoUrls.length : 0;
  if (photoCount > 0) {
    return photoCount > 1 ? `📷 ${photoCount} תמונות` : '📷 תמונה';
  }
  if (Array.isArray(msg.quotedTargets) && msg.quotedTargets.length > 0) {
    return `↩️ ${msg.quotedTargets[0].name}`.slice(0, maxLen);
  }
  return '';
}

export function countUnreadChatMessages(
  messages: MealChatMessage[] | undefined,
  readState: MealChatReadState | undefined,
  viewerRole: 'trainee' | 'coach' | 'admin'
): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  if (viewerRole === 'trainee') {
    const lastRead = readState?.traineeLastReadAt;
    let count = 0;
    for (const msg of messages) {
      if (!msg || msg.deleted) continue;
      if (msg.senderRole !== 'coach' && msg.senderRole !== 'admin') continue;
      if (!lastRead || msg.createdAt > lastRead) count += 1;
    }
    return count;
  }

  const lastRead = readState?.coachLastReadAt;
  let count = 0;
  for (const msg of messages) {
    if (!msg || msg.deleted) continue;
    if (msg.senderRole !== 'trainee') continue;
    if (!lastRead || msg.createdAt > lastRead) count += 1;
  }
  return count;
}

export function buildMealChatSummary(
  messages: MealChatMessage[] | undefined,
  readState?: MealChatReadState
): MealChatSummary | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const activeMessages = messages.filter((m) => m && !m.deleted);
  const lastMsg = activeMessages[activeMessages.length - 1] || messages[messages.length - 1];
  return {
    count: activeMessages.length,
    unreadForCoach: countUnreadChatMessages(messages, readState, 'coach'),
    unreadForTrainee: countUnreadChatMessages(messages, readState, 'trainee'),
    ...(lastMsg
      ? {
          lastMessageId: lastMsg.id,
          lastSenderRole: lastMsg.senderRole,
          lastSenderName: lastMsg.senderName,
          lastPreview: formatChatMessagePreview(lastMsg, MAX_CHAT_PREVIEW_LENGTH),
          lastAt: lastMsg.createdAt,
        }
      : {}),
  };
}

export function getMealChatSummary(
  meal: LoggedMealEntry | undefined,
  opts?: {
    date?: string;
    trainee?: Pick<TraineeProfile, 'id' | 'name' | 'primaryCoachId'>;
  }
): MealChatSummary | undefined {
  if (!meal) return undefined;
  if (Array.isArray(meal.chat)) {
    return buildMealChatSummary(meal.chat, meal.chatReadState);
  }
  if (meal.chatSummary) {
    return meal.chatSummary;
  }
  const effective = getEffectiveMealChat(meal, opts);
  if (effective.length === 0) return undefined;
  return buildMealChatSummary(effective, getEffectiveMealChatReadState(meal, effective));
}

export function getPresetChatSummary(
  preset: SavedMealPreset | undefined,
  trainee?: Pick<TraineeProfile, 'id' | 'name' | 'primaryCoachId'>
): MealChatSummary | undefined {
  if (!preset) return undefined;
  if (Array.isArray(preset.chat)) {
    return buildMealChatSummary(preset.chat, preset.chatReadState);
  }
  if (preset.chatSummary) {
    return preset.chatSummary;
  }
  const effective = getEffectivePresetChat(preset, trainee);
  if (effective.length === 0) return undefined;
  return buildMealChatSummary(effective, getEffectivePresetChatReadState(preset, effective));
}

export function countActiveChatPhotosBySender(
  messages: MealChatMessage[] | undefined,
  senderId: string
): number {
  if (!Array.isArray(messages) || !senderId) return 0;
  let total = 0;
  for (const msg of messages) {
    if (!msg || msg.deleted) continue;
    if (msg.senderId !== senderId) continue;
    total += Array.isArray(msg.photoUrls) ? msg.photoUrls.length : 0;
  }
  return total;
}

export function canSenderAddChatPhotos(
  messages: MealChatMessage[] | undefined,
  senderId: string,
  incomingCount: number,
  maxPhotos = MAX_CHAT_PHOTOS_PER_USER_PER_THREAD
): boolean {
  if (incomingCount <= 0) return true;
  return countActiveChatPhotosBySender(messages, senderId) + incomingCount <= maxPhotos;
}

export function buildQuotedTargetFromItem(
  item: LoggedFoodItem,
  parentDish?: LoggedFoodItem
): MealChatQuotedTarget {
  const gramsRaw = Number(item.grams);
  const caloriesRaw = Number(item.macros?.calories);
  return {
    itemId: parentDish ? parentDish.id : item.id,
    ...(parentDish ? { componentId: item.id } : {}),
    name: String(item.name || '').trim().slice(0, 90) || 'פריט',
    ...(parentDish?.name
      ? { parentDishName: String(parentDish.name).trim().slice(0, 90) }
      : {}),
    ...(Number.isFinite(gramsRaw) && gramsRaw > 0
      ? { grams: Math.round(gramsRaw * 10) / 10 }
      : {}),
    ...(Number.isFinite(caloriesRaw) && caloriesRaw >= 0
      ? { calories: Math.round(caloriesRaw) }
      : {}),
    ...(item.unitLabel ? { unitLabel: displayAmountLabel(item).slice(0, 40) } : {}),
  };
}

/**
 * Extracts flat quoted targets across multiple dishes and nested child components from selectionMode IDs.
 * If a parent dish is selected directly, the whole dish is quoted once without duplicating children.
 * If specific components from multiple different dishes are selected, each component is quoted with its parentDishName.
 */
export function buildQuotedTargetsFromSelectedIds(
  items: LoggedFoodItem[],
  selectedIds: Set<string>,
  maxTargets = MAX_CHAT_QUOTED_TARGETS
): MealChatQuotedTarget[] {
  if (!Array.isArray(items) || items.length === 0 || !selectedIds || selectedIds.size === 0) {
    return [];
  }
  const targets: MealChatQuotedTarget[] = [];
  for (const item of items) {
    if (!item) continue;
    if (selectedIds.has(item.id)) {
      targets.push(buildQuotedTargetFromItem(item));
      if (targets.length >= maxTargets) break;
      continue;
    }
    if (Array.isArray(item.components) && item.components.length > 0) {
      for (const comp of item.components) {
        if (!comp) continue;
        if (selectedIds.has(comp.id)) {
          targets.push(buildQuotedTargetFromItem(comp, item));
          if (targets.length >= maxTargets) break;
        }
      }
      if (targets.length >= maxTargets) break;
    }
  }
  return targets;
}

export function buildReplyToMessageSnapshot(
  targetMsg: MealChatMessage
): MealChatMessageReply {
  return {
    messageId: targetMsg.id,
    senderName: targetMsg.senderName,
    senderRole: targetMsg.senderRole,
    previewText: formatChatMessagePreview(targetMsg, 120) || DELETED_CHAT_MESSAGE_PLACEHOLDER,
  };
}

export function applyEditToChatMessages(params: {
  messages: MealChatMessage[];
  messageId: string;
  actorId: string;
  text: string;
  photoUrls?: string[];
  nowIso?: string;
}):
  | { ok: true; messages: MealChatMessage[]; updatedMessage: MealChatMessage }
  | { ok: false; error: 'NOT_FOUND' | 'FORBIDDEN' | 'ALREADY_DELETED' | 'EMPTY' } {
  const { messages, messageId, actorId, nowIso = new Date().toISOString() } = params;
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx === -1) return { ok: false, error: 'NOT_FOUND' };
  const target = messages[idx];
  if (target.senderId !== actorId) return { ok: false, error: 'FORBIDDEN' };
  if (target.deleted) return { ok: false, error: 'ALREADY_DELETED' };

  const cleanText = params.text.trim().slice(0, MAX_CHAT_MESSAGE_LENGTH);
  const nextPhotos = params.photoUrls !== undefined ? params.photoUrls : target.photoUrls;
  if (!cleanText && (!nextPhotos || nextPhotos.length === 0)) {
    return { ok: false, error: 'EMPTY' };
  }

  const updatedMessage: MealChatMessage = {
    ...target,
    text: cleanText,
    photoUrls: nextPhotos && nextPhotos.length > 0 ? nextPhotos : undefined,
    editedAt: nowIso,
  };
  const nextMessages = [...messages];
  nextMessages[idx] = updatedMessage;
  return { ok: true, messages: nextMessages, updatedMessage };
}

export function applyDeleteToChatMessages(
  messages: MealChatMessage[],
  messageId: string,
  actorId: string
):
  | { ok: true; messages: MealChatMessage[]; mode: 'hard' | 'soft'; deletedMessage: MealChatMessage }
  | { ok: false; error: 'NOT_FOUND' | 'FORBIDDEN' } {
  const target = messages.find((m) => m.id === messageId);
  if (!target) return { ok: false, error: 'NOT_FOUND' };
  if (target.senderId !== actorId) return { ok: false, error: 'FORBIDDEN' };

  const hasReplies = messages.some(
    (m) => m.id !== messageId && m.replyToMessage?.messageId === messageId
  );

  if (hasReplies) {
    const softDeleted: MealChatMessage = {
      id: target.id,
      ...(target.clientMessageId ? { clientMessageId: target.clientMessageId } : {}),
      senderId: target.senderId,
      senderName: target.senderName,
      senderRole: target.senderRole,
      text: '',
      createdAt: target.createdAt,
      deleted: true,
      ...(target.legacySource ? { legacySource: target.legacySource } : {}),
    };
    return {
      ok: true,
      mode: 'soft',
      deletedMessage: softDeleted,
      messages: messages.map((m) => (m.id === messageId ? softDeleted : m)),
    };
  }

  return {
    ok: true,
    mode: 'hard',
    deletedMessage: target,
    messages: messages.filter((m) => m.id !== messageId),
  };
}

export type ThreadTargetItemsLookup = {
  targetKind: MealChatTargetKind;
  date?: string;
  mealSlotId?: string;
  presetId?: string;
};

/**
 * Extracts slim unread-chat alerts for logged dates trimmed outside the trainee's 14-day window
 * so GET /api/data stays compact (FOT) while the Bell Notification Center still surfaces older chats.
 */
export function computeOlderUnreadChatAlerts(
  trainee: TraineeProfile,
  cutoffDateIso: string,
  preserveDates: string[] = [],
  limit = 25
): OlderUnreadChatAlert[] {
  const rawLogs = trainee.logs || {};
  const preserveSet = new Set(preserveDates.filter(Boolean));
  const alerts: OlderUnreadChatAlert[] = [];

  for (const [dateKey, dayLog] of Object.entries(rawLogs)) {
    if (!dayLog || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
    if (dateKey >= cutoffDateIso || preserveSet.has(dateKey)) continue;

    for (const [slotId, meal] of Object.entries(dayLog.meals || {})) {
      if (!meal) continue;
      const summary = getMealChatSummary(meal, { date: dateKey, trainee });
      if (!summary || summary.unreadForTrainee <= 0) continue;
      alerts.push({
        date: dateKey,
        mealSlotId: slotId,
        mealSlotName: resolveSlotDisplayName(trainee, slotId),
        unreadCount: summary.unreadForTrainee,
        lastSenderName: summary.lastSenderName || 'מאמן',
        lastPreview: summary.lastPreview || '',
        lastAt: summary.lastAt || meal.updatedAt || `${dateKey}T12:00:00.000Z`,
        ...(summary.lastMessageId ? { lastMessageId: summary.lastMessageId } : {}),
      });
    }
  }

  alerts.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));
  return alerts.slice(0, limit);
}

export function countSavedPresetsUnreadForTrainee(trainee: TraineeProfile): number {
  let total = 0;
  for (const preset of trainee.savedMeals || []) {
    const s = getPresetChatSummary(preset, trainee);
    if (s && s.unreadForTrainee > 0) total += s.unreadForTrainee;
  }
  return total;
}

export function countSavedPresetsUnreadForCoach(trainee: TraineeProfile): number {
  let total = 0;
  for (const preset of trainee.savedMeals || []) {
    const s = getPresetChatSummary(preset, trainee);
    if (s && s.unreadForCoach > 0) total += s.unreadForCoach;
  }
  return total;
}

export function countAllUnreadForCoach(trainee: TraineeProfile): {
  totalUnread: number;
  mealsUnread: number;
  savedMealsUnread: number;
} {
  let mealsUnread = 0;
  for (const [dateKey, dayLog] of Object.entries(trainee.logs || {})) {
    if (!dayLog || dateKey === '__profile_meta') continue;
    for (const meal of Object.values(dayLog.meals || {})) {
      const s = getMealChatSummary(meal, { date: dateKey, trainee });
      if (s && s.unreadForCoach > 0) mealsUnread += s.unreadForCoach;
    }
  }
  const savedMealsUnread = countSavedPresetsUnreadForCoach(trainee);
  return {
    totalUnread: mealsUnread + savedMealsUnread,
    mealsUnread,
    savedMealsUnread,
  };
}
