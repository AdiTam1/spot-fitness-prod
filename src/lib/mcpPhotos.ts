/**
 * Meal photos for agents (MCP): list, view, add and remove the photos of one logged meal, and edit the photo note.
 * Photos are the trainee's own private images (image_id from upload_image); nothing is ever returned as a URL.
 */
import type { LoggedMealEntry, TraineeProfile } from '@/types/nutrition';
import { israelDateKey } from '@/lib/mcpWater';
import type { AgentCallContext } from '@/lib/mcpGuard';
import { agentWrite, dayWindow, fail, fingerprint, isValidDateKey, loadForRead, safeText, type DiaryResult } from '@/lib/mcpDiary';
import { decodeBase64Image, downscaleForAgent, imageBudgetOk, imageViewUrl, loadStoredImage, ownImagePath } from '@/lib/mcpMedia';
import { extractMediaPathFromUrl } from '@/lib/mediaServer';
import { AGENT_DEVICE_ID, buildDetailsEditEvent, prependHistoryEvent, resolveMealPhotos } from '@/lib/mealHistory';

export const MAX_MEAL_PHOTOS = 8;

function thread(input: { date?: string; meal_slot_id: string }, now: Date) {
  const date = input.date ?? israelDateKey(now);
  const slotId = safeText(input.meal_slot_id, 60);
  if (!isValidDateKey(date)) return fail('INVALID_INPUT', 'date must be YYYY-MM-DD');
  if (!slotId) return fail('INVALID_INPUT', 'meal_slot_id is required (see get_day.slots)');
  return { date, slotId };
}

export async function getMealPhotosForAgent(traineeId: string, input: { date?: string; meal_slot_id: string }, ctx: AgentCallContext, now: Date = new Date()) {
  const loaded = await loadForRead(traineeId, ctx, now, 'media:read', dayWindow(input.date, now));
  if (!loaded.ok) return loaded;
  const th = thread(input, now);
  if ('ok' in th) return th;
  const meal = loaded.t.logs?.[th.date]?.meals?.[th.slotId];
  const urls = resolveMealPhotos(meal);
  return {
    ok: true as const,
    date: th.date,
    meal_slot_id: th.slotId,
    count: urls.length,
    photos: urls.map((u, i) => ({ index: i, kind: extractMediaPathFromUrl(u) ? 'stored' : u.startsWith('data:image/') ? 'inline' : 'external' })),
    photo_note: meal?.photoNote ? safeText(meal.photoNote, 300) : undefined,
    note: 'Use get_meal_photo with an index to look at one photo.',
  };
}

export async function getMealPhotoForAgent(traineeId: string, input: { date?: string; meal_slot_id: string; index?: number }, ctx: AgentCallContext, now: Date = new Date()): Promise<DiaryResult<{ index: number; mime_type: string; data_base64: string }>> {
  const loaded = await loadForRead(traineeId, ctx, now, 'media:read', dayWindow(input.date, now));
  if (!loaded.ok) return loaded;
  const th = thread(input, now);
  if ('ok' in th) return th;
  const urls = resolveMealPhotos(loaded.t.logs?.[th.date]?.meals?.[th.slotId]);
  const index = Math.floor(Number(input.index ?? 0));
  if (!Number.isInteger(index) || index < 0 || index >= urls.length) return fail('NOT_FOUND', urls.length ? `index must be 0-${urls.length - 1}` : 'This meal has no photos');
  if (!(await imageBudgetOk(traineeId, 'view'))) return fail('UNAVAILABLE', 'Image viewing limit reached for now. Try again later.');
  const url = urls[index];
  let stored: { buffer: Buffer; mime: string } | null = null;
  const path = extractMediaPathFromUrl(url);
  if (path) {
    if (!path.startsWith(`trainees/${traineeId}/`)) return fail('NOT_FOUND', 'Photo is not available');
    stored = await loadStoredImage(path);
  } else if (url.startsWith('data:image/')) {
    stored = decodeBase64Image(url);
  }
  if (!stored) return fail('NOT_FOUND', 'Photo is not available');
  const out = await downscaleForAgent(stored);
  return { ok: true, index, mime_type: out.mime, data_base64: out.buffer.toString('base64') };
}

function withPhotos(meal: LoggedMealEntry, urls: string[], extra: Partial<LoggedMealEntry> = {}): LoggedMealEntry {
  return { ...meal, photoDataUrls: urls, photoDataUrl: urls[0], ...extra };
}

/** Records a photo / description change as its own version in the meal history, like the app does. */
function withDetailsEvent(t: TraineeProfile, prev: LoggedMealEntry, next: LoggedMealEntry, now: Date): LoggedMealEntry {
  const ev = buildDetailsEditEvent(prev, next, { id: t.id, name: t.name, role: 'trainee', deviceId: AGENT_DEVICE_ID }, now.toISOString());
  return ev ? { ...next, history: prependHistoryEvent(prev.history, ev) } : next;
}

export async function addMealPhotoForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; image_id: string; photo_note?: string; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const th = thread(input, now);
  if ('ok' in th) return th;
  const path = ownImagePath(traineeId, input.image_id);
  if (!path || !path.startsWith(`trainees/${traineeId}/meal/`)) return fail('INVALID_INPUT', 'image_id must come from upload_image with purpose "meal" (images uploaded for analysis are deleted after a day)');
  const url = imageViewUrl(path);
  const note = input.photo_note === undefined ? undefined : safeText(input.photo_note, 300);
  const { date, slotId } = th;
  return agentWrite<{ date: string; meal_slot_id: string; photo_count: number; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.add_meal_photo:${fingerprint([date, slotId, path, note ?? ''])}`,
    scope: 'media:write',
    alsoScopes: ['diary:write'],
    date,
    replay: (t) => ({ ok: true, date, meal_slot_id: slotId, photo_count: resolveMealPhotos(t.logs?.[date]?.meals?.[slotId]).length, replayed: true }),
    apply: (t) => {
      const day = t.logs?.[date];
      const meal = day?.meals?.[slotId];
      if (!day || !meal) return fail('NOT_FOUND', 'Log at least one item in this meal before adding a photo (see add_food_item)');
      const urls = resolveMealPhotos(meal);
      if (urls.includes(url)) return fail('INVALID_INPUT', 'This image is already attached to the meal');
      if (urls.length >= MAX_MEAL_PHOTOS) return fail('MEAL_FULL', `A meal can hold at most ${MAX_MEAL_PHOTOS} photos`);
      const nextMeal = withDetailsEvent(t, meal, withPhotos(meal, [...urls, url], { ...(note !== undefined ? { photoNote: note } : {}), updatedAt: now.toISOString() }), now);
      return { next: { ...t, logs: { ...t.logs, [date]: { ...day, meals: { ...day.meals, [slotId]: nextMeal } } } }, result: { ok: true, date, meal_slot_id: slotId, photo_count: urls.length + 1, replayed: false } };
    },
  });
}

export async function removeMealPhotoForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; index: number; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const th = thread(input, now);
  if ('ok' in th) return th;
  const index = Math.floor(Number(input.index));
  if (!Number.isInteger(index) || index < 0) return fail('INVALID_INPUT', 'index must be a number from get_meal_photos');
  const { date, slotId } = th;
  return agentWrite<{ date: string; meal_slot_id: string; photo_count: number; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.remove_meal_photo:${fingerprint([date, slotId, index])}`,
    scope: 'media:write',
    alsoScopes: ['diary:write'],
    date,
    replay: (t) => ({ ok: true, date, meal_slot_id: slotId, photo_count: resolveMealPhotos(t.logs?.[date]?.meals?.[slotId]).length, replayed: true }),
    apply: (t) => {
      const day = t.logs?.[date];
      const meal = day?.meals?.[slotId];
      const urls = resolveMealPhotos(meal);
      if (!day || !meal || index >= urls.length) return fail('NOT_FOUND', 'No photo with this index (see get_meal_photos)');
      const gone = urls[index];
      // Only the live list changes: the registry (photoStore) keeps the photo for the history versions that show it.
      const goneHashes = new Set(Object.entries(meal.photoStore || {}).filter(([, v]) => v === gone).map(([h]) => h));
      const rest = urls.filter((_, i) => i !== index);
      const nextMeal = withDetailsEvent(t, meal, withPhotos(meal, rest, { photoMetas: (meal.photoMetas || []).filter((m) => !goneHashes.has(m.hash)), updatedAt: now.toISOString() }), now);
      return { next: { ...t, logs: { ...t.logs, [date]: { ...day, meals: { ...day.meals, [slotId]: nextMeal } } } }, result: { ok: true, date, meal_slot_id: slotId, photo_count: rest.length, replayed: false } };
    },
  });
}

export async function setMealPhotoNoteForAgent(
  traineeId: string,
  input: { date?: string; meal_slot_id: string; photo_note: string; idempotency_key: string },
  ctx: AgentCallContext,
  now: Date = new Date()
) {
  const th = thread(input, now);
  if ('ok' in th) return th;
  const note = safeText(input.photo_note, 300);
  const { date, slotId } = th;
  return agentWrite<{ date: string; meal_slot_id: string; replayed: boolean }>(traineeId, ctx, now, {
    key: input.idempotency_key,
    action: `mcp.set_meal_photo_note:${fingerprint([date, slotId, note])}`,
    scope: 'media:write',
    alsoScopes: ['diary:write'],
    date,
    replay: () => ({ ok: true, date, meal_slot_id: slotId, replayed: true }),
    apply: (t) => {
      const day = t.logs?.[date];
      const meal = day?.meals?.[slotId];
      if (!day || !meal) return fail('NOT_FOUND', 'No such meal on that date');
      const nextMeal = withDetailsEvent(t, meal, { ...meal, photoNote: note || undefined, updatedAt: now.toISOString() }, now);
      return { next: { ...t, logs: { ...t.logs, [date]: { ...day, meals: { ...day.meals, [slotId]: nextMeal } } } }, result: { ok: true, date, meal_slot_id: slotId, replayed: false } };
    },
  });
}
