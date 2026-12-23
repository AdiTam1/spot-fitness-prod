import { NextRequest, NextResponse } from 'next/server';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { checkRateLimit, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { downloadMealMediaFromStorage, extractMediaPathFromUrl } from '@/lib/mediaServer';
import {
  getServerMetaAndCoachesState,
  getSingleTraineeFromServer,
  isSuperAdmin,
  updateServerMetaState,
} from '@/lib/serverStore';
import {
  applySuggestion,
  dismissSuggestion,
  getReviewCounts,
  getSuggestion,
  listAdminLog,
  listPendingSourceChanges,
  listPendingSuggestions,
  migrateGlobalFoodsToCatalog,
  rankDuplicateCandidates,
  reasonMessage,
  recordFixSuggestion,
  resolveSourceChange,
  resolveTargetItem,
  suggestionIntegrityProblems,
  undoAdminAction,
  type FixSuggestion,
} from '@/lib/catalogVerified';
import { lookupAllBarcodesUnified, searchSqlAndCachedCatalog } from '@/lib/scrapers/scraperStore';
import { reviewAiRow } from '@/lib/aiBarcodeStore';
import { publishUploadedCatalogImage } from '@/lib/catalogImageSync';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';
import type { CustomFoodItem, FoodCatalogItem, MacroTargets } from '@/types/nutrition';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 30;

/**
 * Admin review of catalog values ("SPOT verified"). Super admin only.
 *
 * GET  ?view=queue                 -> counts, pending fix suggestions, pending source changes, recent admin log
 * GET  ?view=counts                -> counts only (dashboard badge)
 * GET  ?view=detail&id=<sugg id>   -> one suggestion with its target row, photo, duplicates, integrity problems
 * POST { action: 'open', foodId, traineeId? }                         -> open a personal product for review
 * POST { action: 'apply', id, mode: 'replace'|'publish', targetId?, valuesFrom?: 'fix'|'target', includeImage? }
 * POST { action: 'dismiss', id, note? }
 * POST { action: 'resolve-source', catalogId, choice: 'keep_admin'|'take_source' }
 * POST { action: 'undo', logId }
 * POST { action: 'migrate-globals' }    -> legacy global products (sent in every sync) become verified catalog rows
 */

const FORBIDDEN = { error: 'גישה מותרת למנהל מערכת ראשי בלבד' };

/** The owner's own product (it holds the photo; the suggestion row does not). */
async function loadOwnerFood(s: FixSuggestion): Promise<CustomFoodItem | null> {
  if (s.payload.ownerKind === 'coach') {
    const state = await getServerMetaAndCoachesState();
    return (state.coachCustomFoods?.[s.ownerId] || []).find((c) => c.id === s.id) || null;
  }
  const tr = await getSingleTraineeFromServer(s.ownerId);
  return (tr?.customFoods || []).find((c) => c.id === s.id) || null;
}

async function imageBufferOf(ref: string | undefined): Promise<Buffer | null> {
  if (!ref) return null;
  const m = /^data:image\/(?:jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(ref.trim());
  if (m) return Buffer.from(m[1], 'base64');
  const path = extractMediaPathFromUrl(ref);
  if (!path) return null;
  const dl = await downloadMealMediaFromStorage(path);
  return dl.ok && dl.buffer ? dl.buffer : null;
}

async function findOwnedFood(
  foodId: string,
  traineeId: string
): Promise<{ food: CustomFoodItem; owner: { id: string; kind: 'trainee' | 'coach'; name?: string } } | null> {
  if (traineeId) {
    const tr = await getSingleTraineeFromServer(traineeId);
    const food = (tr?.customFoods || []).find((c) => c.id === foodId);
    if (tr && food) return { food, owner: { id: tr.id, kind: 'trainee', name: tr.name } };
  }
  const state = await getServerMetaAndCoachesState();
  for (const [coachId, list] of Object.entries(state.coachCustomFoods || {})) {
    const food = list.find((c) => c.id === foodId);
    if (food) {
      const coach = state.coaches.find((c) => c.id === coachId);
      return { food, owner: { id: coachId, kind: 'coach', name: coach?.name || food.ownerName } };
    }
  }
  return null;
}

async function duplicatesFor(s: FixSuggestion, excludeId: string) {
  const pool: FoodCatalogItem[] = [];
  const tasks: Array<Promise<void>> = [];
  if (s.payload.barcode) {
    tasks.push(
      lookupAllBarcodesUnified(s.payload.barcode)
        .then((items) => {
          pool.push(...items);
        })
        .catch(() => undefined)
    );
  }
  tasks.push(
    searchSqlAndCachedCatalog({ query: s.payload.name.slice(0, 40), limit: 16 })
      .then((r) => {
        pool.push(...r.items);
      })
      .catch(() => undefined)
  );
  await Promise.all(tasks);
  return rankDuplicateCandidates(s.payload, pool, excludeId);
}

async function aiApply(aiId: string, values: MacroTargets): Promise<boolean> {
  const res = await reviewAiRow(aiId, 'edit', { id: 'coach-admin' }, { per100g: values }, { allowUnflagged: true });
  return res.ok;
}

async function publishImage(catalogId: string, buf: Buffer): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await publishUploadedCatalogImage(catalogId, buf);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

export const GET = withTelemetryHandler('/api/admin/catalog-verified', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) return auth.response;
  const session = auth.session;
  ctx.setActor(session);
  if (!isSuperAdmin(session)) return NextResponse.json(FORBIDDEN, { status: 403 });

  const sp = new URL(request.url).searchParams;
  const view = sp.get('view') || 'queue';
  ctx.setActionName(`catalog_verified_${view}`);

  if (view === 'counts') {
    return NextResponse.json({ counts: await getReviewCounts() });
  }

  if (view === 'detail') {
    const id = sanitizeText(sp.get('id') || '', 80);
    const s = id ? await getSuggestion(id) : null;
    if (!s) return NextResponse.json({ error: 'ההצעה לא נמצאה' }, { status: 404 });
    const [target, ownerFood, others] = await Promise.all([
      s.catalogId ? resolveTargetItem(s.catalogId) : Promise.resolve({ item: null, inDb: false }),
      loadOwnerFood(s).catch(() => null),
      listPendingSuggestions(200),
    ]);
    const duplicates = await duplicatesFor(s, s.catalogId);
    return NextResponse.json({
      suggestion: s,
      target: target.item,
      targetInDb: target.inDb,
      image: s.payload.hasImage ? ownerFood?.imageDataUrl || null : null,
      ownerStillHasFood: Boolean(ownerFood),
      problems: suggestionIntegrityProblems(s),
      duplicates,
      sameTarget: s.catalogId
        ? others.filter((o) => o.id !== s.id && o.catalogId === s.catalogId).map((o) => ({
            id: o.id,
            ownerName: o.payload.ownerName,
            per100g: o.payload.per100g,
          }))
        : [],
    });
  }

  const [counts, suggestions, sourceChanges, log] = await Promise.all([
    getReviewCounts(),
    listPendingSuggestions(100),
    listPendingSourceChanges(100),
    listAdminLog(40),
  ]);
  return NextResponse.json({
    counts,
    suggestions: suggestions.map((s) => ({ ...s, problems: suggestionIntegrityProblems(s) })),
    sourceChanges,
    log,
  });
});

export const POST = withTelemetryHandler('/api/admin/catalog-verified', async (request: NextRequest, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }
  const auth = await authenticateActiveSession(request, { touchLastSeen: true });
  if (!auth.ok) return auth.response;
  const session = auth.session;
  ctx.setActor(session);
  if (!isSuperAdmin(session)) return NextResponse.json(FORBIDDEN, { status: 403 });

  const rl = checkRateLimit(`catalog-verified:${session.id}`, 60, 60);
  if (!rl.allowed) return NextResponse.json({ error: 'יותר מדי פעולות, נסה שוב בעוד דקה' }, { status: 429 });

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'גוף הבקשה אינו תקין' }, { status: 400 });
  }
  const action = sanitizeText(body.action, 30);
  ctx.setActionName(`catalog_verified_${action || 'unknown'}`);
  const actor = { id: session.id, name: session.name };

  if (action === 'open') {
    const foodId = sanitizeText(body.foodId, 80);
    const traineeId = sanitizeText(body.traineeId, 60);
    if (!foodId) return NextResponse.json({ error: 'חסר מזהה מוצר' }, { status: 400 });
    const found = await findOwnedFood(foodId, traineeId);
    if (!found) return NextResponse.json({ error: 'המוצר המבוקש לא נמצא' }, { status: 404 });
    const s = await recordFixSuggestion(found.food, found.owner, { force: true });
    if (!s) return NextResponse.json({ error: 'לא ניתן לפתוח את המוצר לבדיקה' }, { status: 500 });
    return NextResponse.json({ ok: true, id: s.id, status: s.status });
  }

  if (action === 'apply') {
    const id = sanitizeText(body.id, 80);
    const mode = body.mode === 'publish' ? 'publish' : body.mode === 'replace' ? 'replace' : null;
    if (!id || !mode) return NextResponse.json({ error: 'בקשה חסרה' }, { status: 400 });
    const s = await getSuggestion(id);
    if (!s) return NextResponse.json({ error: 'ההצעה לא נמצאה' }, { status: 404 });
    let image: Buffer | null = null;
    if (body.includeImage === true && s.payload.hasImage) {
      const ownerFood = await loadOwnerFood(s).catch(() => null);
      image = await imageBufferOf(ownerFood?.imageDataUrl).catch(() => null);
    }
    const res = await applySuggestion({
      suggestionId: id,
      mode,
      targetId: sanitizeText(body.targetId, 120) || undefined,
      valuesFrom: body.valuesFrom === 'target' ? 'target' : 'fix',
      image,
      actor,
      note: sanitizeText(body.note, 300) || undefined,
      publishImage,
      aiApply,
    });
    if (!res.ok) {
      const status = res.reason === 'not_pending' || res.reason === 'exists' ? 409 : 422;
      return NextResponse.json({ error: res.message, reason: res.reason }, { status });
    }
    return NextResponse.json({
      ok: true,
      catalogId: res.catalogId,
      logId: res.logId,
      imagePublished: res.imagePublished,
      ...(body.includeImage === true && !res.imagePublished
        ? { warning: `המוצר עודכן, אבל התמונה לא פורסמה${res.imageError ? `: ${res.imageError}` : ''}` }
        : {}),
    });
  }

  if (action === 'dismiss') {
    const id = sanitizeText(body.id, 80);
    const res = await dismissSuggestion(id, actor, sanitizeText(body.note, 300) || undefined);
    if (!res.ok) return NextResponse.json({ error: res.message, reason: res.reason }, { status: 409 });
    return NextResponse.json({ ok: true });
  }

  if (action === 'resolve-source') {
    const catalogId = sanitizeText(body.catalogId, 120);
    const choice = body.choice === 'take_source' ? 'take_source' : body.choice === 'keep_admin' ? 'keep_admin' : null;
    if (!catalogId || !choice) return NextResponse.json({ error: 'בקשה חסרה' }, { status: 400 });
    const res = await resolveSourceChange(catalogId, choice, actor);
    if (!res.ok) return NextResponse.json({ error: res.message, reason: res.reason }, { status: 409 });
    return NextResponse.json({ ok: true });
  }

  if (action === 'undo') {
    const logId = Number(body.logId);
    if (!Number.isInteger(logId) || logId <= 0) return NextResponse.json({ error: 'בקשה חסרה' }, { status: 400 });
    const res = await undoAdminAction(logId, actor);
    if (!res.ok) return NextResponse.json({ error: res.message, reason: res.reason }, { status: 409 });
    return NextResponse.json({ ok: true, catalogId: res.catalogId });
  }

  if (action === 'migrate-globals') {
    const state = await getServerMetaAndCoachesState();
    const globals = state.globalCustomFoods || [];
    if (globals.length === 0) return NextResponse.json({ ok: true, moved: 0, failed: [] });
    const { moved, failed } = await migrateGlobalFoodsToCatalog(globals, actor);
    // Photos of legacy global products were visible to everyone already: carry them to the public catalog.
    let imagesPublished = 0;
    for (const food of globals) {
      if (!moved.includes(food.id) || !food.imageDataUrl) continue;
      const buf = await imageBufferOf(food.imageDataUrl).catch(() => null);
      if (buf && (await publishImage(food.id, buf)).ok) imagesPublished += 1;
    }
    if (moved.length > 0) {
      const movedSet = new Set(moved);
      await updateServerMetaState((prev) => ({
        ...prev,
        globalCustomFoods: (prev.globalCustomFoods || []).filter((c) => !movedSet.has(c.id)),
      }));
    }
    return NextResponse.json({ ok: true, moved: moved.length, imagesPublished, failed });
  }

  return NextResponse.json({ error: reasonMessage('invalid_choice') }, { status: 400 });
});
