/**
 * What a TRAINEE may put into a meal through /api/data, beyond what the UI normally sends. Pure helpers.
 * The UI never produces these shapes; anyone talking to the API directly could:
 *  - coach feedback (coaches are the only authors),
 *  - coach edit marks on items they added themselves,
 *  - a free-text "time" (the UI sends HH:MM),
 *  - more photos / bigger photos / foreign URL schemes than the UI allows.
 */
import { normalizeHhMmTime } from '@/lib/numericInput';
import type { LoggedFoodItem, LoggedMealEntry } from '@/types/nutrition';

/** The drawer shrinks photos to ~600px (about 100 KB); this is far above that and far below a DB-row problem. */
export const MAX_INLINE_PHOTO_CHARS = 1_500_000;
export const MAX_MEAL_PHOTOS = 16;
export const MAX_MEALS_PER_DAY = 40;

const INLINE_IMAGE_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif|heic|heif);base64,/i;

/** Inline images of a sane size, our own `/api/media/view` links, and https links. Anything else (javascript:, http:, huge blobs) is dropped. */
export function isAllowedTraineePhotoUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const u = raw.trim();
  if (!u || u.length > MAX_INLINE_PHOTO_CHARS) return false;
  if (u.startsWith('data:')) return INLINE_IMAGE_RE.test(u);
  if (u.startsWith('/api/media/view')) return u.length < 2000;
  return /^https:\/\//i.test(u) && u.length < 2000;
}

export function filterTraineePhotoUrls(urls: readonly string[]): string[] {
  return urls.filter(isAllowedTraineePhotoUrl).slice(0, MAX_MEAL_PHOTOS);
}

const COACH_MARK_KEYS = ['coachBadge', 'coachPrevSummary', 'coachEditedAt', 'coachEditedBy'] as const;

/**
 * Coach edit marks on items: a trainee may clear them (that is "seen"), never create or change them.
 * A mark is kept only when the stored item had exactly that value.
 */
export function guardItemCoachMarks(next: LoggedFoodItem[], prev: readonly LoggedFoodItem[] | undefined): LoggedFoodItem[] {
  const prevById = new Map((prev || []).map((i) => [i.id, i]));
  let out: LoggedFoodItem[] | null = null;
  next.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const stored = prevById.get(item.id) as unknown as Record<string, unknown> | undefined;
    const rec = item as unknown as Record<string, unknown>;
    let fixed: Record<string, unknown> | null = null;
    for (const key of COACH_MARK_KEYS) {
      if (rec[key] === undefined) continue;
      if (stored && stored[key] === rec[key]) continue;
      fixed = fixed || { ...rec };
      delete fixed[key];
    }
    if (fixed) {
      out = out || [...next];
      out[idx] = fixed as unknown as LoggedFoodItem;
    }
  });
  return out || next;
}

/** `mealTime`: HH:MM (normalised); anything else falls back to the stored value. */
export function guardMealTime(raw: unknown, stored: string | undefined): string | undefined {
  if (raw === undefined || raw === null || raw === '') return typeof raw === 'string' ? raw : undefined;
  return normalizeHhMmTime(raw) ?? stored;
}

export function guardPhotoStore(store: LoggedMealEntry['photoStore']): LoggedMealEntry['photoStore'] {
  if (!store || typeof store !== 'object') return store;
  const entries = Object.entries(store as Record<string, unknown>).filter(([, v]) => isAllowedTraineePhotoUrl(v)).slice(0, 20);
  return Object.fromEntries(entries) as LoggedMealEntry['photoStore'];
}
