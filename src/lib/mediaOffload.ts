import crypto from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { getR2Config, uploadR2Object } from '@/lib/r2Storage';
import {
  MAX_MEAL_MEDIA_BYTES,
  buildMediaViewUrl,
  detectSafeImageMimeFromBuffer,
  extFromMediaMimeType,
  isValidMediaObjectPath,
} from '@/lib/mediaServer';
import { getSingleTraineeFromServer, updateTraineeAtomic } from '@/lib/serverStore';
import { mutateSystemMetaBackup } from '@/lib/supabase';
import type {
  CustomFoodItem,
  LoggedMealEntry,
  PendingAiMealJob,
  SavedMealPreset,
  TraineeProfile,
} from '@/types/nutrition';

const DATA_IMAGE_RE =
  /^data:(image\/(?:jpeg|jpg|png|webp|heic|heif));base64,([A-Za-z0-9+/=\s]+)$/i;

declare global {
  // eslint-disable-next-line no-var
  var __spotTraineeOffloadActive: Set<string> | undefined;
  var __spotOffloadSkipLogged: boolean | undefined;
  // eslint-disable-next-line no-var
  var __spotTraineeOffloadLastRun: Map<string, number> | undefined;
}

export function isInlineBase64ImageUrl(raw?: string | null): raw is string {
  return typeof raw === 'string' && DATA_IMAGE_RE.test(raw.trim());
}

function addIfInlineDataUrl(raw: unknown, out: Set<string>): void {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (DATA_IMAGE_RE.test(trimmed)) {
      out.add(trimmed);
    }
  }
}

export function collectTraineeInlineBase64Urls(
  trainee: TraineeProfile,
  limit = 60
): string[] {
  const found = new Set<string>();
  const add = (val: unknown) => {
    if (found.size >= limit) return;
    addIfInlineDataUrl(val, found);
  };

  for (const day of Object.values(trainee.logs || {})) {
    if (!day?.meals) continue;
    for (const meal of Object.values(day.meals)) {
      if (!meal) continue;
      add(meal.photoDataUrl);
      for (const u of meal.photoDataUrls || []) add(u);
      if (meal.photoStore) {
        for (const v of Object.values(meal.photoStore)) add(v);
      }
      for (const msg of meal.chat || []) {
        for (const u of msg?.photoUrls || []) add(u);
      }
      if (found.size >= limit) break;
    }
    if (found.size >= limit) break;
  }

  for (const preset of trainee.savedMeals || []) {
    if (!preset) continue;
    add(preset.photoDataUrl);
    for (const u of preset.photoDataUrls || []) add(u);
    for (const msg of preset.chat || []) {
      for (const u of msg?.photoUrls || []) add(u);
    }
    if (found.size >= limit) break;
  }

  for (const cf of trainee.customFoods || []) {
    if (!cf) continue;
    add(cf.imageDataUrl);
    if (found.size >= limit) break;
  }

  for (const job of trainee.pendingAiJobs || []) {
    if (!job) continue;
    for (const u of job.photoDataUrls || []) add(u);
    for (const p of job.retryPayload?.photos || []) add(p?.dataUrl);
    if (found.size >= limit) break;
  }

  return Array.from(found);
}

export function hasTraineeInlineBase64(trainee: TraineeProfile): boolean {
  return collectTraineeInlineBase64Urls(trainee, 1).length > 0;
}

function replaceStringList(
  urls: string[] | undefined,
  replacedMap: Map<string, string>
): { list: string[] | undefined; count: number } {
  if (!Array.isArray(urls) || urls.length === 0) {
    return { list: urls, count: 0 };
  }
  let count = 0;
  let changed = false;
  const next = urls.map((u) => {
    const trimmed = typeof u === 'string' ? u.trim() : '';
    const mapped = trimmed ? replacedMap.get(trimmed) : undefined;
    if (mapped && mapped !== u) {
      changed = true;
      count += 1;
      return mapped;
    }
    return u;
  });
  return { list: changed ? next : urls, count };
}

export function replaceInlineBase64InTrainee(
  trainee: TraineeProfile,
  replacedMap: Map<string, string>
): {
  trainee: TraineeProfile;
  replacedCount: number;
  cleanedCompletedJobRetry: boolean;
} {
  let replacedCount = 0;
  let cleanedCompletedJobRetry = false;
  let logsChanged = false;
  const nextLogs: TraineeProfile['logs'] = { ...(trainee.logs || {}) };

  if (replacedMap.size > 0) {
    for (const [dateKey, day] of Object.entries(trainee.logs || {})) {
      if (!day?.meals) continue;
      let dayChanged = false;
      const nextMeals: Record<string, LoggedMealEntry> = { ...day.meals };

      for (const [slotId, meal] of Object.entries(day.meals)) {
        if (!meal) continue;
        let mealChanged = false;

        let nextPrimary = meal.photoDataUrl;
        if (meal.photoDataUrl) {
          const mapped = replacedMap.get(meal.photoDataUrl.trim());
          if (mapped && mapped !== meal.photoDataUrl) {
            nextPrimary = mapped;
            mealChanged = true;
            replacedCount += 1;
          }
        }

        const arrRes = replaceStringList(meal.photoDataUrls, replacedMap);
        if (arrRes.count > 0) {
          mealChanged = true;
          replacedCount += arrRes.count;
        }

        let nextStore = meal.photoStore;
        if (meal.photoStore) {
          let storeChanged = false;
          const updatedStore: Record<string, string> = { ...meal.photoStore };
          for (const [hashKey, rawVal] of Object.entries(meal.photoStore)) {
            if (typeof rawVal !== 'string') continue;
            const mapped = replacedMap.get(rawVal.trim());
            if (mapped && mapped !== rawVal) {
              updatedStore[hashKey] = mapped;
              storeChanged = true;
              mealChanged = true;
              replacedCount += 1;
            }
          }
          if (storeChanged) nextStore = updatedStore;
        }

        let nextChat = meal.chat;
        if (Array.isArray(meal.chat) && meal.chat.length > 0) {
          let chatChanged = false;
          const mappedChat = meal.chat.map((msg) => {
            if (!msg?.photoUrls?.length) return msg;
            const cRes = replaceStringList(msg.photoUrls, replacedMap);
            if (cRes.count === 0) return msg;
            chatChanged = true;
            mealChanged = true;
            replacedCount += cRes.count;
            return { ...msg, photoUrls: cRes.list };
          });
          if (chatChanged) nextChat = mappedChat;
        }

        if (mealChanged) {
          dayChanged = true;
          nextMeals[slotId] = {
            ...meal,
            ...(nextPrimary !== undefined ? { photoDataUrl: nextPrimary } : {}),
            ...(arrRes.list !== undefined ? { photoDataUrls: arrRes.list } : {}),
            ...(nextStore !== undefined ? { photoStore: nextStore } : {}),
            ...(nextChat !== undefined ? { chat: nextChat } : {}),
          };
        }
      }

      if (dayChanged) {
        logsChanged = true;
        nextLogs[dateKey] = { ...day, meals: nextMeals };
      }
    }
  }

  let savedChanged = false;
  let nextSaved = trainee.savedMeals;
  if (replacedMap.size > 0 && Array.isArray(trainee.savedMeals)) {
    const mappedSaved: SavedMealPreset[] = trainee.savedMeals.map((preset) => {
      if (!preset) return preset;
      let changed = false;
      let nextPrimary = preset.photoDataUrl;
      if (preset.photoDataUrl) {
        const mapped = replacedMap.get(preset.photoDataUrl.trim());
        if (mapped && mapped !== preset.photoDataUrl) {
          nextPrimary = mapped;
          changed = true;
          replacedCount += 1;
        }
      }
      const arrRes = replaceStringList(preset.photoDataUrls, replacedMap);
      if (arrRes.count > 0) {
        changed = true;
        replacedCount += arrRes.count;
      }
      let nextPresetChat = preset.chat;
      if (Array.isArray(preset.chat) && preset.chat.length > 0) {
        let chatChanged = false;
        const mappedChat = preset.chat.map((msg) => {
          if (!msg?.photoUrls?.length) return msg;
          const cRes = replaceStringList(msg.photoUrls, replacedMap);
          if (cRes.count === 0) return msg;
          chatChanged = true;
          changed = true;
          replacedCount += cRes.count;
          return { ...msg, photoUrls: cRes.list };
        });
        if (chatChanged) nextPresetChat = mappedChat;
      }
      if (!changed) return preset;
      savedChanged = true;
      return {
        ...preset,
        ...(nextPrimary !== undefined ? { photoDataUrl: nextPrimary } : {}),
        ...(arrRes.list !== undefined ? { photoDataUrls: arrRes.list } : {}),
        ...(nextPresetChat !== undefined ? { chat: nextPresetChat } : {}),
      };
    });
    if (savedChanged) nextSaved = mappedSaved;
  }

  let customChanged = false;
  let nextCustom = trainee.customFoods;
  if (replacedMap.size > 0 && Array.isArray(trainee.customFoods)) {
    const mappedCustom: CustomFoodItem[] = trainee.customFoods.map((cf) => {
      if (!cf?.imageDataUrl) return cf;
      const mapped = replacedMap.get(cf.imageDataUrl.trim());
      if (!mapped || mapped === cf.imageDataUrl) return cf;
      customChanged = true;
      replacedCount += 1;
      return { ...cf, imageDataUrl: mapped };
    });
    if (customChanged) nextCustom = mappedCustom;
  }

  let jobsChanged = false;
  let nextJobs = trainee.pendingAiJobs;
  if (Array.isArray(trainee.pendingAiJobs)) {
    const mappedJobs: PendingAiMealJob[] = trainee.pendingAiJobs.map((job) => {
      if (!job) return job;
      let changed = false;
      const arrRes = replaceStringList(job.photoDataUrls, replacedMap);
      if (arrRes.count > 0) {
        changed = true;
        replacedCount += arrRes.count;
      }

      let nextRetry = job.retryPayload;
      if (job.status === 'completed' && job.retryPayload) {
        nextRetry = undefined;
        changed = true;
        cleanedCompletedJobRetry = true;
      } else if (job.retryPayload?.photos && replacedMap.size > 0) {
        let retryPhotosChanged = false;
        const mappedPhotos = job.retryPayload.photos.map((p) => {
          if (!p?.dataUrl) return p;
          const mapped = replacedMap.get(p.dataUrl.trim());
          if (mapped && mapped !== p.dataUrl) {
            retryPhotosChanged = true;
            changed = true;
            replacedCount += 1;
            return { ...p, dataUrl: mapped };
          }
          return p;
        });
        if (retryPhotosChanged) {
          nextRetry = { ...job.retryPayload, photos: mappedPhotos };
        }
      }

      if (!changed) return job;
      jobsChanged = true;
      return {
        ...job,
        ...(arrRes.list !== undefined ? { photoDataUrls: arrRes.list } : {}),
        retryPayload: nextRetry,
      };
    });
    if (jobsChanged) nextJobs = mappedJobs;
  }

  if (!logsChanged && !savedChanged && !customChanged && !jobsChanged) {
    return { trainee, replacedCount: 0, cleanedCompletedJobRetry: false };
  }

  return {
    trainee: {
      ...trainee,
      ...(logsChanged ? { logs: nextLogs } : {}),
      ...(savedChanged ? { savedMeals: nextSaved } : {}),
      ...(customChanged ? { customFoods: nextCustom } : {}),
      ...(jobsChanged ? { pendingAiJobs: nextJobs } : {}),
    },
    replacedCount,
    cleanedCompletedJobRetry,
  };
}

export async function offloadInlineBase64StringsToR2(
  rawDataUrls: string[],
  keyPrefix: string,
  opts: { maxCount?: number; concurrency?: number; errors?: string[] } = {}
): Promise<Map<string, string>> {
  const replaced = new Map<string, string>();
  const cfg = getR2Config();
  if (!cfg.privateConfigured || cfg.privateDriver === 'minio') {
    return replaced;
  }

  const maxCount = Math.max(1, Math.min(40, opts.maxCount ?? 12));
  const concurrency = Math.max(1, Math.min(4, opts.concurrency ?? 3));
  const cleanPrefix = keyPrefix.replace(/^\/+|\/+$/g, '');
  const queue = rawDataUrls.slice(0, maxCount);
  let cursor = 0;

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (cursor < queue.length) {
      const idx = cursor++;
      const dataUrl = queue[idx];
      const match = dataUrl.match(DATA_IMAGE_RE);
      if (!match) continue;
      const base64 = match[2].replace(/\s+/g, '');
      if (!base64) continue;

      let buf: Buffer;
      try {
        buf = Buffer.from(base64, 'base64');
      } catch {
        continue;
      }
      if (buf.byteLength === 0 || buf.byteLength > MAX_MEAL_MEDIA_BYTES) continue;

      const sniffedMime = detectSafeImageMimeFromBuffer(buf);
      if (!sniffedMime) continue;

      const sha16 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
      const ext = extFromMediaMimeType(sniffedMime);
      const objectPath = `${cleanPrefix}/${sha16}.${ext}`;
      if (!isValidMediaObjectPath(objectPath)) continue;

      const up = await uploadR2Object({
        bucket: cfg.privateBucket,
        key: objectPath,
        body: buf,
        contentType: sniffedMime,
        cacheControl: 'private, max-age=31536000, immutable',
        timeoutMs: 10_000,
      });
      if (up.ok) {
        replaced.set(dataUrl, buildMediaViewUrl(objectPath));
      } else {
        console.error('[media-offload] R2 upload failed', objectPath, up.error || 'unknown');
        opts.errors?.push(`${objectPath}: ${up.error || 'unknown'}`);
      }
    }
  });

  await Promise.all(workers);
  return replaced;
}

export async function offloadTraineeInlineBase64ToR2(
  traineeId: string,
  maxImages = 15,
  diag?: { errors: string[]; found?: number; thrown?: string }
): Promise<{ offloadedCount: number; remainingCount: number }> {
  if (!traineeId) return { offloadedCount: 0, remainingCount: 0 };
  const activeSet = (globalThis.__spotTraineeOffloadActive ??= new Set<string>());
  if (activeSet.has(traineeId)) {
    return { offloadedCount: 0, remainingCount: 0 };
  }
  activeSet.add(traineeId);

  try {
    const trainee = await getSingleTraineeFromServer(traineeId);
    if (!trainee) return { offloadedCount: 0, remainingCount: 0 };

    const allBase64 = collectTraineeInlineBase64Urls(trainee, 100);
    if (diag) diag.found = allBase64.length;
    const hasCompletedJobRetry = (trainee.pendingAiJobs || []).some(
      (j) => j?.status === 'completed' && Boolean(j.retryPayload)
    );
    if (allBase64.length === 0 && !hasCompletedJobRetry) {
      return { offloadedCount: 0, remainingCount: 0 };
    }

    const safeTid = traineeId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    if (!safeTid || safeTid.length < 3) {
      return { offloadedCount: 0, remainingCount: allBase64.length };
    }

    const replacedMap =
      allBase64.length > 0
        ? await offloadInlineBase64StringsToR2(allBase64, `trainees/${safeTid}/meal`, {
            maxCount: maxImages,
            concurrency: 3,
            errors: diag?.errors,
          })
        : new Map<string, string>();

    if (replacedMap.size === 0 && !hasCompletedJobRetry) {
      return { offloadedCount: 0, remainingCount: allBase64.length };
    }

    await updateTraineeAtomic(traineeId, (cur) => {
      const res = replaceInlineBase64InTrainee(cur, replacedMap);
      if (res.replacedCount === 0 && !res.cleanedCompletedJobRetry) {
        return null;
      }
      return res.trainee;
    });

    return {
      offloadedCount: replacedMap.size,
      remainingCount: Math.max(0, allBase64.length - replacedMap.size),
    };
  } catch (err) {
    if (diag) diag.thrown = err instanceof Error ? err.message : String(err);
    console.error(
      '[media-offload] failed for trainee',
      traineeId,
      err instanceof Error ? err.message : String(err)
    );
    return { offloadedCount: 0, remainingCount: 0 };
  } finally {
    activeSet.delete(traineeId);
  }
}

export function scheduleTraineeBase64OffloadToR2(
  traineeId: string,
  maxImages = 15
): void {
  const cfg = getR2Config();
  if (!cfg.privateConfigured || cfg.privateDriver === 'minio' || !traineeId) {
    if (traineeId && !globalThis.__spotOffloadSkipLogged) {
      globalThis.__spotOffloadSkipLogged = true;
      console.warn(
        '[media-offload] skipped: private R2 configured=%s driver=%s',
        cfg.privateConfigured,
        cfg.privateDriver
      );
    }
    return;
  }
  const activeSet = (globalThis.__spotTraineeOffloadActive ??= new Set<string>());
  const lastRunMap = (globalThis.__spotTraineeOffloadLastRun ??= new Map<string, number>());
  const now = Date.now();
  const prevAt = lastRunMap.get(traineeId) || 0;
  if (activeSet.has(traineeId) || now - prevAt < 45_000) {
    return;
  }
  lastRunMap.set(traineeId, now);

  const task = offloadTraineeInlineBase64ToR2(traineeId, maxImages).then(() => {});
  try {
    waitUntil(task);
  } catch {
    void task.catch(() => {});
  }
}

export async function offloadSystemMetaCustomFoodsToR2(
  maxImages = 15
): Promise<{ offloadedCount: number }> {
  const cfg = getR2Config();
  if (!cfg.privateConfigured || cfg.privateDriver === 'minio') {
    return { offloadedCount: 0 };
  }

  let offloadedTotal = 0;

  // Read-only probe + upload before atomic meta mutation
  const { supabase } = await import('@/lib/supabase');
  if (!supabase) return { offloadedCount: 0 };
  const { data } = await supabase
    .from('nutrition_templates')
    .select('meals')
    .eq('id', '__spot_system_coaches_and_groups__')
    .maybeSingle();

  const meta = data?.meals as
    | {
        globalCustomFoods?: CustomFoodItem[];
        coachCustomFoods?: Record<string, CustomFoodItem[]>;
      }
    | undefined;
  if (!meta) return { offloadedCount: 0 };

  const globalUploads = new Set<string>();
  for (const cf of meta.globalCustomFoods || []) {
    addIfInlineDataUrl(cf?.imageDataUrl, globalUploads);
  }
  const coachBuckets = new Map<string, Set<string>>();
  for (const [cId, list] of Object.entries(meta.coachCustomFoods || {})) {
    const set = new Set<string>();
    for (const cf of list || []) addIfInlineDataUrl(cf?.imageDataUrl, set);
    if (set.size > 0) coachBuckets.set(cId, set);
  }

  if (globalUploads.size === 0 && coachBuckets.size === 0) {
    return { offloadedCount: 0 };
  }

  let remainingBudget = maxImages;
  const globalReplaced =
    globalUploads.size > 0
      ? await offloadInlineBase64StringsToR2(
          Array.from(globalUploads),
          'coaches/coach-admin/custom_food',
          { maxCount: remainingBudget, concurrency: 3 }
        )
      : new Map<string, string>();
  remainingBudget = Math.max(0, remainingBudget - globalReplaced.size);
  offloadedTotal += globalReplaced.size;

  const coachReplaced = new Map<string, Map<string, string>>();
  for (const [cId, set] of Array.from(coachBuckets.entries())) {
    if (remainingBudget <= 0) break;
    const safeCid = cId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    if (!safeCid || safeCid.length < 3) continue;
    const map = await offloadInlineBase64StringsToR2(
      Array.from(set),
      `coaches/${safeCid}/custom_food`,
      { maxCount: remainingBudget, concurrency: 3 }
    );
    if (map.size > 0) {
      coachReplaced.set(cId, map);
      remainingBudget = Math.max(0, remainingBudget - map.size);
      offloadedTotal += map.size;
    }
  }

  if (offloadedTotal === 0) return { offloadedCount: 0 };

  await mutateSystemMetaBackup((cur) => {
    let anyChanged = false;
    const nextGlobal = (cur.globalCustomFoods || []).map((cf) => {
      if (!cf?.imageDataUrl) return cf;
      const mapped = globalReplaced.get(cf.imageDataUrl.trim());
      if (!mapped || mapped === cf.imageDataUrl) return cf;
      anyChanged = true;
      return { ...cf, imageDataUrl: mapped };
    });

    const nextCoachFoods: Record<string, CustomFoodItem[]> = { ...(cur.coachCustomFoods || {}) };
    for (const [cId, map] of Array.from(coachReplaced.entries())) {
      const list = nextCoachFoods[cId];
      if (!Array.isArray(list)) continue;
      let listChanged = false;
      const updatedList = list.map((cf) => {
        if (!cf?.imageDataUrl) return cf;
        const mapped = map.get(cf.imageDataUrl.trim());
        if (!mapped || mapped === cf.imageDataUrl) return cf;
        listChanged = true;
        anyChanged = true;
        return { ...cf, imageDataUrl: mapped };
      });
      if (listChanged) nextCoachFoods[cId] = updatedList;
    }

    if (!anyChanged) return null;
    return {
      globalCustomFoods: nextGlobal,
      coachCustomFoods: nextCoachFoods,
    };
  });

  return { offloadedCount: offloadedTotal };
}

export function scheduleSystemMetaCustomFoodsOffloadToR2(): void {
  const cfg = getR2Config();
  if (!cfg.privateConfigured || cfg.privateDriver === 'minio') return;
  const key = '__system_meta_custom_foods__';
  const activeSet = (globalThis.__spotTraineeOffloadActive ??= new Set<string>());
  const lastRunMap = (globalThis.__spotTraineeOffloadLastRun ??= new Map<string, number>());
  const now = Date.now();
  if (activeSet.has(key) || now - (lastRunMap.get(key) || 0) < 60_000) return;
  activeSet.add(key);
  lastRunMap.set(key, now);

  const task = offloadSystemMetaCustomFoodsToR2(15)
    .catch(() => {})
    .finally(() => {
      activeSet.delete(key);
    });
  try {
    waitUntil(task);
  } catch {
    void task;
  }
}
