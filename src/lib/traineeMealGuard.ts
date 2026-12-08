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

const hostOf = (raw: string | undefined | null): string | null => {
  if (!raw) return null;
  try {
    return new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`).hostname.toLowerCase();
  } catch {
    return null;
  }
};

/** Hosts that may serve a meal photo: our app, our storage (Supabase / R2), read from the same env the CSP uses. */
export function allowedPhotoHosts(env: Record<string, string | undefined> = process.env): { exact: Set<string>; suffixes: string[] } {
  const exact = new Set<string>(['fitness.spot-base.com', 'fitness-media.spot-base.com']);
  for (const v of [
    env.SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_R2_PUBLIC_URL,
    env.NEXT_PUBLIC_APP_URL,
    env.APP_URL,
    env.VERCEL_URL,
    env.VERCEL_PROJECT_PRODUCTION_URL,
  ]) {
    const h = hostOf(v);
    if (h) exact.add(h);
  }
  return { exact, suffixes: ['.supabase.co', '.supabase.in', '.r2.cloudflarestorage.com'] };
}

/**
 * Inline images of a sane size, our own `/api/media/view` links, and https links to OUR hosts only (a trainee-chosen
 * foreign URL would be loaded by the coach's browser and tell the trainee when the coach looked).
 * `alreadyStored` lets a URL that is already saved on the meal through, so an old meal never loses a photo.
 */
export function isAllowedTraineePhotoUrl(raw: unknown, alreadyStored?: ReadonlySet<string>): raw is string {
  if (typeof raw !== 'string') return false;
  const u = raw.trim();
  if (!u) return false;
  // already on the meal: keep it whatever its size or host (an old meal never loses a photo), but never a script scheme
  if (alreadyStored?.has(raw) && (INLINE_IMAGE_RE.test(u) || /^(https:\/\/|\/api\/media\/view)/i.test(u))) return true;
  if (u.length > MAX_INLINE_PHOTO_CHARS) return false;
  if (u.startsWith('data:')) return INLINE_IMAGE_RE.test(u);
  if (u.startsWith('/api/media/view')) return u.length < 2000;
  if (!/^https:\/\//i.test(u) || u.length >= 2000) return false;
  const host = hostOf(u);
  if (!host) return false;
  const { exact, suffixes } = allowedPhotoHosts();
  return exact.has(host) || suffixes.some((s) => host.endsWith(s));
}

export function filterTraineePhotoUrls(urls: readonly string[], alreadyStored?: ReadonlySet<string>): string[] {
  return urls.filter((u) => isAllowedTraineePhotoUrl(u, alreadyStored)).slice(0, MAX_MEAL_PHOTOS);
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

export function guardPhotoStore(store: LoggedMealEntry['photoStore'], alreadyStored?: ReadonlySet<string>): LoggedMealEntry['photoStore'] {
  if (!store || typeof store !== 'object') return store;
  const all = Object.entries(store as Record<string, unknown>);
  const entries = all.filter(([, v]) => isAllowedTraineePhotoUrl(v, alreadyStored)).slice(0, 20);
  // same object when nothing was dropped, so callers can tell a guarded value from a legit one by identity
  return entries.length === all.length ? store : (Object.fromEntries(entries) as LoggedMealEntry['photoStore']);
}

/**
 * A link to OUR media proxy (`/api/media/view?path=…`), relative or on one of our hosts. `extractMediaPathFromUrl` alone
 * accepts ANY host that ends in that path, which would let a foreign URL pass as "storage".
 */
export function isOwnMediaViewUrl(raw: string, extractPath: (u: string) => string | null): boolean {
  const u = raw.trim();
  if (!extractPath(u)) return false;
  if (u.startsWith('/')) return true;
  const host = hostOf(u);
  if (!host || !/^https:\/\//i.test(u)) return false;
  const { exact, suffixes } = allowedPhotoHosts();
  return exact.has(host) || suffixes.some((x) => host.endsWith(x));
}
