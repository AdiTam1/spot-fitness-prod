import { NextRequest, NextResponse } from 'next/server';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { extractMediaPathFromUrl } from '@/lib/mediaServer';
import {
  checkRateLimit,
  generateSecureId,
  sanitizeNumber,
  sanitizeText,
  verifyCsrfOrigin,
} from '@/lib/serverAuth';
import {
  canCoachAccessTrainee,
  getCustomFoodsContextForUser,
  getServerMetaAndCoachesState,
  getSingleTraineeFromServer,
  getSingleTraineeOutcomeFromServer,
  isSuperAdmin,
  updateServerMetaState,
  updateTraineeAtomic,
} from '@/lib/serverStore';
import {
  computePer100gFromServing,
  resolveVisibleCustomFoodsForCoach,
  resolveVisibleCustomFoodsForTrainee,
} from '@/lib/customFoods';
import {
  CustomFoodItem,
  CustomFoodScope,
  FoodUnit,
  MacroTargets,
} from '@/types/nutrition';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';
import { buildSanitizedCustomFood } from '@/lib/customFoodBuild';
import {
  buildSharedCopy,
  capReachedMessage,
  findShareDuplicateIndex,
  insertWithinCap,
  shareIntegrityProblems,
} from '@/lib/customFoodShare';
import { closeSuggestionForDeletedFood, recordFixSuggestion } from '@/lib/catalogVerified';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

const MAX_TRAINEE_CUSTOM_FOODS = 150;
const MAX_COACH_CUSTOM_FOODS = 250;
const MAX_GLOBAL_CUSTOM_FOODS = 300;

export const GET = withTelemetryHandler(
  '/api/food/custom',
  async (request: NextRequest, ctx) => {
    const auth = await authenticateActiveSession(request);
    if (!auth.ok) return auth.response;
    const session = auth.session;
    ctx.setActor(session);
    ctx.setActionName('custom_foods_list');

    if (session.role === 'trainee') {
      const traineeOutcome = await getSingleTraineeOutcomeFromServer(session.id);
      if (traineeOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: 'תקלה זמנית בחיבור למסד הנתונים — נסה שוב בעוד רגע', transient: true },
          { status: 503 }
        );
      }
      const trainee = traineeOutcome.trainee;
      if (!trainee || trainee.status !== 'active') {
        return NextResponse.json({ error: 'חשבון מתאמן אינו פעיל' }, { status: 403 });
      }
      const coachIds = [
        trainee.primaryCoachId,
        ...(trainee.sharedCoachIds || []),
      ].filter(Boolean);
      const foodsCtx = await getCustomFoodsContextForUser({ coachIds });
      const items = resolveVisibleCustomFoodsForTrainee(
        trainee,
        foodsCtx.coachCustomFoods,
        foodsCtx.globalCustomFoods
      );
      return NextResponse.json({ customFoods: items });
    }

    const { searchParams } = new URL(request.url);
    const traineeId = sanitizeText(searchParams.get('traineeId') || '', 60);

    if (traineeId) {
      const [traineeOutcome, metaState] = await Promise.all([
        getSingleTraineeOutcomeFromServer(traineeId),
        getServerMetaAndCoachesState(),
      ]);
      if (traineeOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: 'תקלה זמנית בחיבור למסד הנתונים — נסה שוב בעוד רגע', transient: true },
          { status: 503 }
        );
      }
      const trainee = traineeOutcome.trainee;
      if (!trainee || !canCoachAccessTrainee(session, trainee)) {
        return NextResponse.json({ error: 'אין הרשאה למתאמן זה' }, { status: 403 });
      }
      return NextResponse.json({
        customFoods: resolveVisibleCustomFoodsForTrainee(
          trainee,
          metaState.coachCustomFoods,
          metaState.globalCustomFoods
        ),
        traineeCustomFoods: trainee.customFoods || [],
        myCoachCustomFoods: metaState.coachCustomFoods?.[session.id] || [],
        globalCustomFoods: metaState.globalCustomFoods || [],
      });
    }

    const metaState = await getServerMetaAndCoachesState();
    return NextResponse.json({
      customFoods: resolveVisibleCustomFoodsForCoach(
        session.id,
        session.role,
        metaState.coachCustomFoods,
        metaState.globalCustomFoods
      ),
      myCoachCustomFoods: metaState.coachCustomFoods?.[session.id] || [],
      globalCustomFoods: metaState.globalCustomFoods || [],
    });
  }
);

export const POST = withTelemetryHandler(
  '/api/food/custom',
  async (request: NextRequest, ctx) => {
    if (!verifyCsrfOrigin(request)) {
      ctx.setErrorCode('CSRF_BLOCKED', 'בקשה אינה מורשית');
      return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
    }

    const auth = await authenticateActiveSession(request, { touchLastSeen: true });
    if (!auth.ok) return auth.response;
    const session = auth.session;
    ctx.setActor(session);

    const rl = checkRateLimit(`custom-foods:${session.id}`, 45, 60);
    if (!rl.allowed) {
      return NextResponse.json({ error: 'בקשות רבות מדי, המתן רגע' }, { status: 429 });
    }

    try {
      const body = (await request.json()) as Record<string, unknown>;
      const op = sanitizeText(body.op, 40) || 'upsert';
      ctx.setActionName(`custom_food_${op}`);

      let metaStateCache: Awaited<ReturnType<typeof getServerMetaAndCoachesState>> | null = null;
      const getMetaState = async () => {
        if (!metaStateCache) {
          metaStateCache = await getServerMetaAndCoachesState();
        }
        return metaStateCache;
      };

      // -----------------------------------------------------------------------
      // 1. מחיקת מוצר אישי עם RBAC קפדני לפי scope
      // -----------------------------------------------------------------------
      if (op === 'delete') {
        const foodId = sanitizeText(body.id, 80);
        const scope = (sanitizeText(body.scope, 30) || 'trainee') as CustomFoodScope;
        if (!foodId) {
          return NextResponse.json({ error: 'חסר מזהה מוצר למחיקה' }, { status: 400 });
        }

        if (scope === 'global') {
          if (!isSuperAdmin(session)) {
            return NextResponse.json(
              { error: 'רק מנהל ראשי רשאי למחוק מוצר מערכתי' },
              { status: 403 }
            );
          }
          const updatedMeta = await updateServerMetaState((prev) => ({
            ...prev,
            globalCustomFoods: (prev.globalCustomFoods || []).filter(
              (c) => c.id !== foodId
            ),
          }));
          return NextResponse.json({
            ok: true,
            globalCustomFoods: updatedMeta.globalCustomFoods || [],
          });
        }

        if (scope === 'coach-private' || scope === 'coach-trainees') {
          if (session.role === 'trainee') {
            return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
          }
          const ownerCoachId = session.id;
          const updatedMeta = await updateServerMetaState((prev) => ({
            ...prev,
            coachCustomFoods: {
              ...(prev.coachCustomFoods || {}),
              [ownerCoachId]: (prev.coachCustomFoods?.[ownerCoachId] || []).filter(
                (c) => c.id !== foodId
              ),
            },
          }));
          await closeSuggestionForDeletedFood(foodId);
          return NextResponse.json({
            ok: true,
            myCoachCustomFoods: updatedMeta.coachCustomFoods?.[ownerCoachId] || [],
          });
        }

        const targetTraineeId =
          session.role === 'trainee'
            ? session.id
            : sanitizeText(body.traineeId, 60);
        if (!targetTraineeId) {
          return NextResponse.json({ error: 'חסר מזהה מתאמן' }, { status: 400 });
        }
        const trainee = await getSingleTraineeFromServer(targetTraineeId);
        if (
          !trainee ||
          (session.role === 'trainee'
            ? trainee.id !== session.id
            : !canCoachAccessTrainee(session, trainee))
        ) {
          return NextResponse.json({ error: 'אין הרשאה למחוק מוצר זה' }, { status: 403 });
        }

        const { next } = await updateTraineeAtomic(targetTraineeId, (prevTr) => ({
          ...prevTr,
          customFoods: (prevTr.customFoods || []).filter((c) => c.id !== foodId),
        }));
        const nextTraineeFoods = next?.customFoods || [];
        await closeSuggestionForDeletedFood(foodId);
        return NextResponse.json({
          ok: true,
          traineeId: targetTraineeId,
          traineeCustomFoods: nextTraineeFoods,
        });
      }

      // -----------------------------------------------------------------------
      // 2. קידום / שיתוף מוצר קיים של מתאמן (או של המאמן) לכלל מתאמני המאמן
      // -----------------------------------------------------------------------
      if (op === 'share-to-trainees') {
        if (session.role === 'trainee') {
          return NextResponse.json(
            { error: 'רק מאמן רשאי לשתף מוצרים לשאר המתאמנים' },
            { status: 403 }
          );
        }
        const sourceItemId = sanitizeText(body.sourceItemId ?? body.id, 80);
        const sourceTraineeId = sanitizeText(body.sourceTraineeId ?? body.traineeId, 60);

        const state = await getMetaState();
        let sourceItem: CustomFoodItem | undefined;
        if (sourceTraineeId) {
          const tr = await getSingleTraineeFromServer(sourceTraineeId);
          if (!tr || !canCoachAccessTrainee(session, tr)) {
            return NextResponse.json({ error: 'אין הרשאה למתאמן זה' }, { status: 403 });
          }
          sourceItem = (tr.customFoods || []).find((c) => c.id === sourceItemId);
        } else {
          sourceItem = (state.coachCustomFoods?.[session.id] || []).find(
            (c) => c.id === sourceItemId
          );
        }

        if (!sourceItem) {
          return NextResponse.json({ error: 'המוצר המבוקש לא נמצא' }, { status: 404 });
        }

        const nowIso = new Date().toISOString();
        const ownerCoachId = session.id;
        const currentCoachFoods = [...(state.coachCustomFoods?.[ownerCoachId] || [])];
        const existingIdx = findShareDuplicateIndex(currentCoachFoods, sourceItem);

        const sharedItem = buildSharedCopy(sourceItem, {
          id: existingIdx >= 0 ? currentCoachFoods[existingIdx].id : generateSecureId('cfood'),
          scope: 'coach-trainees',
          ownerId: ownerCoachId,
          ownerRole: session.role,
          ownerName: session.name,
          // A coach sharing to their own trainees keeps the photo (unchanged behaviour).
          includeImage: true,
          nowIso,
        });

        let trimmed: CustomFoodItem[];
        if (existingIdx >= 0) {
          currentCoachFoods[existingIdx] = sharedItem;
          trimmed = currentCoachFoods;
        } else {
          const ins = insertWithinCap(currentCoachFoods, sharedItem, MAX_COACH_CUSTOM_FOODS);
          if (!ins.ok) {
            return NextResponse.json({ error: capReachedMessage(ins.cap, 'coach') }, { status: 409 });
          }
          trimmed = ins.list;
        }
        await updateServerMetaState((prev) => ({
          ...prev,
          coachCustomFoods: {
            ...(prev.coachCustomFoods || {}),
            [ownerCoachId]: trimmed,
          },
        }));

        return NextResponse.json({
          ok: true,
          item: sharedItem,
          myCoachCustomFoods: trimmed,
        });
      }

      // -----------------------------------------------------------------------
      // 3. קידום / שיתוף מוצר לכולם באפליקציה (מנהל ראשי בלבד!)
      // -----------------------------------------------------------------------
      if (op === 'share-global') {
        if (!isSuperAdmin(session)) {
          return NextResponse.json(
            { error: 'רק מנהל המערכת הראשי רשאי לשתף מוצר לכלל המשתמשים' },
            { status: 403 }
          );
        }
        const sourceItemId = sanitizeText(body.sourceItemId ?? body.id, 80);
        const sourceTraineeId = sanitizeText(body.sourceTraineeId ?? body.traineeId, 60);

        const state = await getMetaState();
        let sourceItem: CustomFoodItem | undefined;
        if (sourceTraineeId) {
          const tr = await getSingleTraineeFromServer(sourceTraineeId);
          sourceItem = tr?.customFoods?.find((c) => c.id === sourceItemId);
        }
        if (!sourceItem) {
          for (const coachList of Object.values(state.coachCustomFoods || {})) {
            const hit = coachList.find((c) => c.id === sourceItemId);
            if (hit) {
              sourceItem = hit;
              break;
            }
          }
        }
        if (!sourceItem) {
          return NextResponse.json({ error: 'המוצר המבוקש לא נמצא' }, { status: 404 });
        }

        // Shared values reach every user's search and AI meal analysis: refuse impossible ones.
        const problems = shareIntegrityProblems(sourceItem);
        if (problems.length > 0) {
          return NextResponse.json(
            { error: `לא ניתן לשתף לכולם: ${problems.join(' · ')}. ערוך את הערכים ונסה שוב.`, problems },
            { status: 422 }
          );
        }

        const nowIso = new Date().toISOString();
        const currentGlobal = [...(state.globalCustomFoods || [])];
        const existingIdx = findShareDuplicateIndex(currentGlobal, sourceItem);
        const globalItem = buildSharedCopy(sourceItem, {
          id: existingIdx >= 0 ? currentGlobal[existingIdx].id : generateSecureId('gcfood'),
          scope: 'global',
          ownerId: 'coach-admin',
          ownerRole: 'admin',
          ownerName: session.name,
          // The trainee's photo goes to everyone only when the admin saw it and chose to include it.
          includeImage: body.includeImage === true,
          nowIso,
        });
        let trimmed: CustomFoodItem[];
        if (existingIdx >= 0) {
          currentGlobal[existingIdx] = globalItem;
          trimmed = currentGlobal;
        } else {
          const ins = insertWithinCap(currentGlobal, globalItem, MAX_GLOBAL_CUSTOM_FOODS);
          if (!ins.ok) {
            return NextResponse.json({ error: capReachedMessage(ins.cap, 'global') }, { status: 409 });
          }
          trimmed = ins.list;
        }
        await updateServerMetaState((prev) => ({
          ...prev,
          globalCustomFoods: trimmed,
        }));
        return NextResponse.json({
          ok: true,
          item: globalItem,
          globalCustomFoods: trimmed,
        });
      }

      // -----------------------------------------------------------------------
      // 4. יצירה או עריכה (upsert) של מוצר אישי בכל היקף מורשה
      // -----------------------------------------------------------------------
      const requestedScope = sanitizeText(body.scope, 30) as CustomFoodScope;
      const effectiveScope: CustomFoodScope =
        session.role === 'trainee'
          ? 'trainee'
          : requestedScope || 'coach-trainees';

      if (session.role === 'trainee' && requestedScope && requestedScope !== 'trainee') {
        return NextResponse.json(
          { error: 'מתאמן רשאי ליצור מוצרים אישיים עבור עצמו בלבד' },
          { status: 403 }
        );
      }
      if (effectiveScope === 'global' && !isSuperAdmin(session)) {
        return NextResponse.json(
          { error: 'רק מנהל המערכת הראשי רשאי ליצור מוצר מערכתי לכל המשתמשים' },
          { status: 403 }
        );
      }

      const itemId = sanitizeText(body.id, 80);

      if (effectiveScope === 'global') {
        const state = await getMetaState();
        const currentGlobal = [...(state.globalCustomFoods || [])];
        const existing = itemId ? currentGlobal.find((c) => c.id === itemId) : undefined;
        const built = buildSanitizedCustomFood(body, {
          scope: 'global',
          ownerId: 'coach-admin',
          ownerRole: 'admin',
          ownerName: session.name,
          existingItem: existing,
        });
        if (!built.item) {
          return NextResponse.json({ error: built.error || 'נתונים לא תקינים' }, { status: 400 });
        }
        let nextGlobal: CustomFoodItem[];
        if (existing) {
          nextGlobal = currentGlobal.map((c) => (c.id === built.item!.id ? built.item! : c));
        } else {
          const ins = insertWithinCap(currentGlobal, built.item, MAX_GLOBAL_CUSTOM_FOODS);
          if (!ins.ok) {
            return NextResponse.json({ error: capReachedMessage(ins.cap, 'global') }, { status: 409 });
          }
          nextGlobal = ins.list;
        }
        // אם המוצר היה קודם ברשימת המאמן האדמין (שינוי היקף בעריכה) — נקה משם
        const adminCoachFoods = (state.coachCustomFoods?.['coach-admin'] || []).filter(
          (c) => c.id !== built.item!.id
        );
        await updateServerMetaState((prev) => ({
          ...prev,
          globalCustomFoods: nextGlobal,
          ...(prev.coachCustomFoods?.['coach-admin']
            ? {
                coachCustomFoods: {
                  ...prev.coachCustomFoods,
                  'coach-admin': adminCoachFoods,
                },
              }
            : {}),
        }));
        return NextResponse.json({
          ok: true,
          item: built.item,
          globalCustomFoods: nextGlobal,
          ...(isSuperAdmin(session) ? { myCoachCustomFoods: adminCoachFoods } : {}),
        });
      }

      if (effectiveScope === 'coach-private' || effectiveScope === 'coach-trainees') {
        if (session.role === 'trainee') {
          return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
        }
        const state = await getMetaState();
        const coachId = session.id;
        const currentList = [...(state.coachCustomFoods?.[coachId] || [])];
        const existing = itemId ? currentList.find((c) => c.id === itemId) : undefined;
        const built = buildSanitizedCustomFood(body, {
          scope: effectiveScope,
          ownerId: coachId,
          ownerRole: session.role,
          ownerName: session.name,
          existingItem: existing,
        });
        if (!built.item) {
          return NextResponse.json({ error: built.error || 'נתונים לא תקינים' }, { status: 400 });
        }
        let nextList: CustomFoodItem[];
        if (existing) {
          nextList = currentList.map((c) => (c.id === built.item!.id ? built.item! : c));
        } else {
          const ins = insertWithinCap(currentList, built.item, MAX_COACH_CUSTOM_FOODS);
          if (!ins.ok) {
            return NextResponse.json({ error: capReachedMessage(ins.cap, 'coach') }, { status: 409 });
          }
          nextList = ins.list;
        }
        const nextGlobal = isSuperAdmin(session)
          ? (state.globalCustomFoods || []).filter((c) => c.id !== built.item!.id)
          : state.globalCustomFoods;

        await updateServerMetaState((prev) => ({
          ...prev,
          coachCustomFoods: {
            ...(prev.coachCustomFoods || {}),
            [coachId]: nextList,
          },
          ...(isSuperAdmin(session) ? { globalCustomFoods: nextGlobal } : {}),
        }));
        // A "fix values" copy goes to the super admin's review queue (best effort, never fails the save).
        if (built.item.fixedFrom) {
          await recordFixSuggestion(built.item, { id: coachId, kind: 'coach', name: session.name });
        }
        return NextResponse.json({
          ok: true,
          item: built.item,
          myCoachCustomFoods: nextList,
          ...(isSuperAdmin(session) ? { globalCustomFoods: nextGlobal } : {}),
        });
      }

      // scope === 'trainee'
      const targetTraineeId =
        session.role === 'trainee'
          ? session.id
          : sanitizeText(body.traineeId, 60);
      if (!targetTraineeId) {
        return NextResponse.json({ error: 'יש לבחור מתאמן למוצר האישי' }, { status: 400 });
      }
      const traineeOutcome = await getSingleTraineeOutcomeFromServer(targetTraineeId);
      if (traineeOutcome.dbUnavailable) {
        return NextResponse.json(
          { error: 'תקלה זמנית בחיבור למסד הנתונים — נסה שוב בעוד רגע', transient: true },
          { status: 503 }
        );
      }
      const trainee = traineeOutcome.trainee;
      if (
        !trainee ||
        (session.role === 'trainee'
          ? trainee.status !== 'active'
          : !canCoachAccessTrainee(session, trainee))
      ) {
        return NextResponse.json({ error: 'אין הרשאה למתאמן זה' }, { status: 403 });
      }

      const existing = itemId
        ? (trainee.customFoods || []).find((c) => c.id === itemId)
        : undefined;
      const built = buildSanitizedCustomFood(body, {
        scope: 'trainee',
        ownerId: session.id,
        ownerRole: session.role,
        ownerName: session.name,
        traineeId: targetTraineeId,
        existingItem: existing,
      });
      if (!built.item) {
        return NextResponse.json({ error: built.error || 'נתונים לא תקינים' }, { status: 400 });
      }

      if (!existing && (trainee.customFoods || []).length >= MAX_TRAINEE_CUSTOM_FOODS) {
        return NextResponse.json(
          { error: capReachedMessage(MAX_TRAINEE_CUSTOM_FOODS, 'trainee') },
          { status: 409 }
        );
      }
      const { next } = await updateTraineeAtomic(targetTraineeId, (prevTr) => {
        const list = [...(prevTr.customFoods || [])];
        const idx = list.findIndex((c) => c.id === built.item!.id);
        // Re-checked inside the atomic update; a full list is left as it is (never trimmed).
        if (idx < 0 && list.length >= MAX_TRAINEE_CUSTOM_FOODS) return prevTr;
        const nextList =
          idx >= 0 ? list.map((c) => (c.id === built.item!.id ? built.item! : c)) : [built.item!, ...list];
        return { ...prevTr, customFoods: nextList };
      });
      if (!existing && !(next?.customFoods || []).some((c) => c.id === built.item!.id)) {
        return NextResponse.json(
          { error: capReachedMessage(MAX_TRAINEE_CUSTOM_FOODS, 'trainee') },
          { status: 409 }
        );
      }
      const nextTraineeFoods = next?.customFoods || [];
      // A "fix values" copy goes to the super admin's review queue (best effort, never fails the save).
      if (built.item.fixedFrom) {
        await recordFixSuggestion(built.item, { id: targetTraineeId, kind: 'trainee', name: trainee.name });
      }

      return NextResponse.json({
        ok: true,
        item: built.item,
        traineeId: targetTraineeId,
        traineeCustomFoods: nextTraineeFoods,
      });
    } catch {
      return NextResponse.json({ error: 'בקשה אינה תקינה' }, { status: 400 });
    }
  }
);
