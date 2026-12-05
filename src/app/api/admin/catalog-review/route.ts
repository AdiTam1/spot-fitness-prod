import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import {
  buildApprovedCatalogItem,
  getReviewEntry,
  listReviewQueue,
  macroCalorieMismatch,
  markReviewed,
  parseApproveMacros,
} from '@/lib/catalogReviewQueue';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * GET /api/admin/catalog-review?offset=0&limit=10[&reason=invalid_macro_values][&q=search]
 * Admin only. One small page of products whose scraped nutrition values were rejected and wait for a decision.
 */
export const GET = withTelemetryHandler('/api/admin/catalog-review', async (request: NextRequest, ctx) => {
  ctx.setActionName('catalog_review_list');
  const session = getSessionFromRequest(request);
  if (!session || session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(session);
  const sp = new URL(request.url).searchParams;
  const out = await listReviewQueue({
    limit: Number(sp.get('limit')) || 10,
    offset: Number(sp.get('offset')) || 0,
    reason: sp.get('reason') || undefined,
    q: sp.get('q') || undefined,
  });
  return NextResponse.json(out);
});

/**
 * POST /api/admin/catalog-review
 *  { action: 'approve', id, per100g: {calories, protein, carbs, fat} }  -> writes the product to the catalog
 *  { action: 'dismiss', id }                                            -> marks it dismissed
 */
export const POST = withTelemetryHandler('/api/admin/catalog-review', async (request: NextRequest, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }
  const session = getSessionFromRequest(request);
  if (!session || session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(session);

  let body: { action?: string; id?: string; per100g?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'גוף הבקשה אינו תקין' }, { status: 400 });
  }
  ctx.setActionName(`catalog_review_${body.action || 'unknown'}`);
  const id = sanitizeText(body.id || '', 200);
  if (!id) return NextResponse.json({ error: 'חסר מזהה מוצר' }, { status: 400 });
  ctx.setPendingAudit({ category: 'admin', action: `catalog_review_${body.action || 'unknown'}`, metadata: { id } });

  const entry = await getReviewEntry(id);
  if (!entry) return NextResponse.json({ error: 'המוצר לא נמצא בתור הבדיקה' }, { status: 404 });
  if (entry.status !== 'pending') {
    return NextResponse.json({ error: 'המוצר כבר טופל' }, { status: 409 });
  }

  if (body.action === 'dismiss') {
    const ok = await markReviewed(id, 'dismissed', session.id);
    return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'המוצר כבר טופל' }, { status: 409 });
  }

  if (body.action === 'approve') {
    const macros = parseApproveMacros(body.per100g);
    if (!macros) {
      return NextResponse.json(
        { error: 'ערכים לא תקינים ל-100 גרם (קלוריות עד 950; חלבון, פחמימות ושומן עד 100)' },
        { status: 400 }
      );
    }
    const item = buildApprovedCatalogItem(entry, macros);
    if (!item) return NextResponse.json({ error: 'לא ניתן ליצור פריט קטלוג מהנתונים' }, { status: 400 });

    const { upsertFoodCatalogItemsToSupabase, supabase } = await import('@/lib/supabase');
    const saved = await upsertFoodCatalogItemsToSupabase([item]);
    if (!saved.ok) {
      return NextResponse.json({ error: saved.error || 'שמירה לקטלוג נכשלה' }, { status: 500 });
    }
    // Extra product data (ingredients, allergens, ...) — best effort, the catalog row is already saved.
    if (supabase && entry.details) {
      await supabase.rpc('upsert_food_catalog_details', { p_items: [entry.details] });
    }
    await markReviewed(id, 'approved', session.id);
    return NextResponse.json({ ok: true, id: item.id, calorieMismatch: macroCalorieMismatch(macros) });
  }

  return NextResponse.json({ error: 'פעולה לא מוכרת' }, { status: 400 });
});
