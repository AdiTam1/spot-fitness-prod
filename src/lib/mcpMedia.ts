/**
 * Image handling for agents (MCP). An agent hands over an image once (base64 in a tool call) and gets back an opaque
 * `image_id`; every other tool (AI analysis, chat, meal photos) refers to the image by that id, so the bytes never
 * have to travel through the model again. Images live in the same private storage as the app's own photos
 * (`trainees/<id>/agent_upload/...`), are validated by magic bytes (never by the declared type), size-capped, and an id
 * only works for the trainee that owns it.
 */
import sharp from 'sharp';
import type { AgentScope } from '@/types/nutrition';
import { checkRateLimit, generateSecureId } from '@/lib/serverAuth';
import { getTodayIso } from '@/data/israeliFoodCatalog';
import { consumePersistentRateLimitsSql, isSupabaseConfigured, supabase } from '@/lib/supabase';
import { deleteR2Object, getR2Config, uploadR2Object } from '@/lib/r2Storage';
import { updateTraineeAtomic } from '@/lib/serverStore';
import { runInBackground } from '@/lib/backgroundWork';
import {
  MAX_MEAL_MEDIA_BYTES,
  MEAL_MEDIA_BUCKET,
  buildMediaViewUrl,
  detectSafeImageMimeFromBuffer,
  downloadMealMediaFromStorage,
  ensurePrivateMealMediaBucketIfPossible,
  extFromMediaMimeType,
  isValidMediaObjectPath,
} from '@/lib/mediaServer';
import type { AgentCallContext } from '@/lib/mcpGuard';
import { fail, loadForRead, guardFail, NO_DAYS, type DiaryResult } from '@/lib/mcpDiary';

export const AGENT_UPLOAD_KIND = 'agent_upload';
export type UploadPurpose = 'general' | 'chat' | 'meal';
const KIND_BY_PURPOSE: Record<UploadPurpose, string> = { general: AGENT_UPLOAD_KIND, chat: 'meal_chat', meal: 'meal' };
// Hour = day on purpose: someone reporting a whole day in one evening must not be cut off after 15 photos. The daily
// number is what bounds the Vercel transfer, so an hourly sub-limit would only slow people down.
const UPLOADS_PER_HOUR = 40;
const UPLOADS_PER_DAY = 40;
const VIEWS_PER_HOUR = 30;
const VIEWS_PER_DAY = 30;
/**
 * Largest image an agent may upload. Every byte of it passes through Vercel (Fast Origin Transfer, ~10 GB/month for the
 * whole app), so it is much smaller than the app's own 3.5 MB: a phone photo resized to 1280-1600 px JPEG is 0.2-0.6 MB.
 * Worst case per trainee: 40 uploads x ~2 MB of base64 = ~80 MB/day; typical use is a few MB.
 */
export const MAX_AGENT_IMAGE_BYTES = 1_500_000;

/** Emergency switch for everything that moves image bytes through /api/mcp (Vercel transfer budget): MCP_MEDIA_DISABLED=true. */
export function mediaToolsEnabled(): boolean {
  return process.env.MCP_MEDIA_DISABLED !== 'true';
}
/** Stored images are normalised to this size: keeps storage, AI payloads and the bytes that travel back to agents small. */
const STORE_MAX_SIDE = 1600;
const VIEW_MAX_SIDE = 768;

/**
 * Shared (database-backed) per-trainee budget for image traffic, on top of the in-memory per-instance limiter and the
 * per-token limits of the MCP route: several tokens of one trainee, and several serverless instances, share it.
 * Fails open when the shared limiter is unavailable (same as login), the in-memory limit still applies.
 */
export async function imageBudgetOk(traineeId: string, kind: 'up' | 'view'): Promise<boolean> {
  const hour = kind === 'up' ? UPLOADS_PER_HOUR : VIEWS_PER_HOUR;
  const day = kind === 'up' ? UPLOADS_PER_DAY : VIEWS_PER_DAY;
  if (!checkRateLimit(`mcp-img-${kind}:${traineeId}`, hour, 3600).allowed) return false;
  const shared = await consumePersistentRateLimitsSql({ actorKey: `mcp:img:${kind}:${traineeId}`, hourLimit: hour, dayLimit: day });
  return !(shared.available && !shared.allowed);
}

/** Storage seam: production uses R2 / Supabase Storage; tests inject an in-memory backend. */
export interface AgentMediaBackend {
  put(path: string, buf: Buffer, mime: string): Promise<boolean>;
  get(path: string): Promise<{ buffer: Buffer; mime: string } | null>;
  remove(path: string): Promise<void>;
}
let backendOverride: AgentMediaBackend | null = null;
export function setAgentMediaBackendForTests(b: AgentMediaBackend | null) {
  backendOverride = b;
}

async function putToStorage(path: string, buf: Buffer, mime: string): Promise<boolean> {
  if (backendOverride) return backendOverride.put(path, buf, mime);
  const cfg = getR2Config();
  if ((cfg.privateDriver === 'r2' || cfg.privateDriver === 'dual') && cfg.privateConfigured) {
    const r = await uploadR2Object({ bucket: cfg.privateBucket, key: path, body: buf, contentType: mime, cacheControl: 'private, max-age=31536000, immutable' });
    if (r.ok) return true;
    if (cfg.privateDriver === 'r2') return false;
  }
  const bucket = await ensurePrivateMealMediaBucketIfPossible();
  if (!bucket.ok || !isSupabaseConfigured || !supabase) return false;
  const { error } = await supabase.storage.from(MEAL_MEDIA_BUCKET).upload(path, buf, { contentType: mime, upsert: false });
  return !error;
}

async function removeFromStorage(path: string): Promise<void> {
  if (!isValidMediaObjectPath(path)) return;
  if (backendOverride) return backendOverride.remove(path);
  const cfg = getR2Config();
  if (cfg.privateConfigured && cfg.privateDriver !== 'minio') await deleteR2Object(cfg.privateBucket, path).catch(() => undefined);
  if (cfg.privateDriver !== 'r2' && isSupabaseConfigured && supabase) {
    await supabase.storage.from(MEAL_MEDIA_BUCKET).remove([path]).catch(() => undefined);
  }
}

export async function loadStoredImage(path: string): Promise<{ buffer: Buffer; mime: string } | null> {
  if (backendOverride) return backendOverride.get(path);
  const dl = await downloadMealMediaFromStorage(path);
  return dl.ok && dl.buffer ? { buffer: dl.buffer, mime: dl.mimeType || 'image/jpeg' } : null;
}

/** An image id is the storage path; it must be a valid media path inside THIS trainee's own folder. */
export function ownImagePath(traineeId: string, imageId: unknown): string | null {
  if (typeof imageId !== 'string') return null;
  const p = imageId.trim();
  if (!isValidMediaObjectPath(p) || !p.startsWith(`trainees/${traineeId}/`)) return null;
  return p;
}

export function decodeBase64Image(raw: string, maxBytes: number = MAX_MEAL_MEDIA_BYTES): { buffer: Buffer; mime: string } | null {
  const m = /^data:[^;,]+(?:;[^,;]+)*;base64,/i.exec(raw);
  const b64 = (m ? raw.slice(m[0].length) : raw).replace(/\s+/g, '');
  if (!b64 || b64.length > Math.ceil((maxBytes * 4) / 3) + 8 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(b64)) return null;
  const buffer = Buffer.from(b64, b64.includes('-') || b64.includes('_') ? 'base64url' : 'base64');
  if (buffer.length < 12 || buffer.length > maxBytes) return null;
  const mime = detectSafeImageMimeFromBuffer(buffer);
  return mime ? { buffer, mime } : null;
}

export async function uploadImageForAgent(
  traineeId: string,
  input: { data_base64: string; purpose?: UploadPurpose },
  ctx: AgentCallContext,
  now: Date = new Date()
): Promise<DiaryResult<{ image_id: string; bytes: number; mime_type: string }>> {
  const loaded = await loadForRead(traineeId, ctx, now, 'media:write' as AgentScope, NO_DAYS);
  if (!loaded.ok) return loaded;
  // Charged BEFORE decoding: the bytes already crossed Vercel, so a failed attempt costs as much as a good one, and an
  // agent retrying a broken file must run out of attempts instead of resending megabytes forever.
  if (!(await imageBudgetOk(traineeId, 'up'))) {
    return fail('UNAVAILABLE', `Image upload limit reached (${UPLOADS_PER_HOUR} per hour, ${UPLOADS_PER_DAY} per day, failed attempts included). Do not retry today.`);
  }
  const img = decodeBase64Image(String(input.data_base64 ?? ''), MAX_AGENT_IMAGE_BYTES);
  if (!img) return fail('INVALID_INPUT', `data_base64 must be a JPEG/PNG/WebP/HEIC image up to ${MAX_AGENT_IMAGE_BYTES / 1e6} MB (raw base64 or a data: URL). Resize to 1280 px on the long side and re-encode as JPEG before retrying; do not resend the same file.`)
  const normalised = await normaliseForStorage(img);
  const date = getTodayIso().replace(/[^0-9-]/g, '') || 'misc';
  const kind = KIND_BY_PURPOSE[input.purpose && Object.hasOwn(KIND_BY_PURPOSE, input.purpose) ? input.purpose : 'general'];
  const path = `trainees/${traineeId}/${kind}/${date}/${generateSecureId('img')}.${extFromMediaMimeType(normalised.mime)}`;
  if (!isValidMediaObjectPath(path)) return fail('UNAVAILABLE', 'Could not allocate an image id');
  if (!(await putToStorage(path, normalised.buffer, normalised.mime))) return fail('UNAVAILABLE', 'Image storage is unavailable right now');
  await registerUploadAndSweep(traineeId, path, now);
  return { ok: true, image_id: path, bytes: normalised.buffer.length, mime_type: normalised.mime };
}

async function normaliseForStorage(img: { buffer: Buffer; mime: string }): Promise<{ buffer: Buffer; mime: string }> {
  try {
    const out = await sharp(img.buffer).rotate().resize({ width: STORE_MAX_SIDE, height: STORE_MAX_SIDE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    return out.length < img.buffer.length || img.mime !== 'image/jpeg' ? { buffer: out, mime: 'image/jpeg' } : img;
  } catch {
    return img; // e.g. HEIC without a decoder: keep the validated original
  }
}

export async function downscaleForAgent(stored: { buffer: Buffer; mime: string }): Promise<{ buffer: Buffer; mime: string }> {
  try {
    return { buffer: await sharp(stored.buffer).rotate().resize({ width: VIEW_MAX_SIDE, height: VIEW_MAX_SIDE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 65 }).toBuffer(), mime: 'image/jpeg' };
  } catch {
    return stored; // keep the original bytes if the decoder cannot handle the format (e.g. HEIC without libheif)
  }
}

/** Image for the agent to look at: downscaled JPEG (long side <= 768, ~50-80 KB) so it costs few tokens and little transfer. */
export async function getImageForAgent(
  traineeId: string,
  input: { image_id: string },
  ctx: AgentCallContext,
  now: Date = new Date()
): Promise<DiaryResult<{ image_id: string; mime_type: string; data_base64: string }>> {
  const loaded = await loadForRead(traineeId, ctx, now, 'media:read' as AgentScope, NO_DAYS);
  if (!loaded.ok) return loaded;
  const path = ownImagePath(traineeId, input.image_id);
  if (!path) return fail('INVALID_INPUT', 'image_id is not valid');
  if (!(await imageBudgetOk(traineeId, 'view'))) return fail('UNAVAILABLE', 'Image viewing limit reached for now. Try again later.');
  const stored = await loadStoredImage(path);
  if (!stored) return fail('NOT_FOUND', 'Image not found');
  const { buffer: out, mime } = await downscaleForAgent(stored);
  return { ok: true, image_id: path, mime_type: mime, data_base64: out.toString('base64') };
}

/** Server-side URL the app's own routes understand (used when handing an image to in-process routes). */
export function imageViewUrl(path: string): string {
  return buildMediaViewUrl(path);
}




// ───────────────────────────── cleanup of unused uploads ─────────────────────────────
// Uploads for analysis / barcode reading ("general") are deleted after a day, unless commit_ai_analysis attached them to
// the analysed meal first: it takes them off the tracked list (see planPhotoAttach in mcpAi), so the sweep never sees them.
// Uploads meant for a meal or a chat message are deleted after a week UNLESS the trainee's diary still refers to them.
// No global scan: every upload records itself in the trainee's own `agentUploads` list (max 100) and sweeps that list.
const GENERAL_TTL_MS = 24 * 3600 * 1000;
const ATTACHABLE_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_TRACKED_UPLOADS = 100;

export function isGeneralUpload(path: string): boolean {
  return path.includes(`/${AGENT_UPLOAD_KIND}/`);
}

export function referencedInDiary(logsJson: string, path: string): boolean {
  return logsJson.includes(path) || logsJson.includes(encodeURIComponent(path));
}

/** Pure decision used by the sweep (and tested): which tracked uploads to delete, which to just stop tracking, which to keep. */
export function planUploadSweep(
  entries: { path: string; at: string }[],
  logsJson: string,
  nowMs: number
): { keep: { path: string; at: string }[]; remove: string[] } {
  const keep: { path: string; at: string }[] = [];
  const remove: string[] = [];
  const sorted = [...entries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const overflow = Math.max(0, sorted.length - MAX_TRACKED_UPLOADS);
  sorted.forEach((e, i) => {
    const age = nowMs - Date.parse(e.at);
    const general = isGeneralUpload(e.path);
    const expired = (general ? age > GENERAL_TTL_MS : age > ATTACHABLE_TTL_MS) || i < overflow;
    if (!expired) return void keep.push(e);
    if (general || !referencedInDiary(logsJson, e.path)) remove.push(e.path);
    // referenced attachable uploads simply leave the list: the diary owns them now
  });
  return { keep, remove };
}

async function registerUploadAndSweep(traineeId: string, path: string, now: Date): Promise<void> {
  try {
    let toDelete: string[] = [];
    await updateTraineeAtomic(traineeId, (t) => {
      toDelete = [];
      const entries = [...(t.agentUploads || []), { path, at: now.toISOString() }];
      const needsLogs = entries.some((e) => !isGeneralUpload(e.path) && now.getTime() - Date.parse(e.at) > ATTACHABLE_TTL_MS);
      const plan = planUploadSweep(entries, needsLogs ? JSON.stringify(t.logs || {}) : '', now.getTime());
      toDelete = plan.remove;
      return { ...t, agentUploads: plan.keep };
    });
    if (toDelete.length) runInBackground(Promise.all(toDelete.map((p) => removeFromStorage(p))));
  } catch {
    // best effort: a failed sweep must never fail the upload
  }
}
