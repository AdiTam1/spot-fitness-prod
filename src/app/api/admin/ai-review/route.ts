import { NextRequest, NextResponse } from 'next/server';
import {
  adminValuesAcceptable,
  listFlaggedAiRows,
  reviewAiRow,
  type AiBarcodeRow,
  type AiReviewAction,
} from '@/lib/aiBarcodeStore';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { sanitizeNumber, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';
import type { MacroTargets } from '@/types/nutrition';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** Compact row for the admin list: one small object per product, no duplicated payloads. */
function toListItem(r: AiBarcodeRow) {
  return {
    id: r.id,
    barcode: r.barcode,
    queryKey: r.queryKey,
    name: r.name,
    brand: r.brand,
    category: r.category,
    per100g: r.per100g,
    units: r.units.slice(0, 6),
    sourceUrls: r.sourceUrls.slice(0, 3),
    note: r.note,
    reason: r.reviewReason || '',
    model: r.model || '',
    createdAt: r.createdAt || null,
    acceptable: adminValuesAcceptable(r.per100g),
  };
}

/**
 * GET /api/admin/ai-review
 * Super-admin only: AI products whose values failed the plausibility checks and wait for a decision.
 * Loaded when the tab opens (no polling).
 */
export const GET = withTelemetryHandler('/api/admin/ai-review', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request, { touchLastSeen: false });
  if (!auth.ok) return auth.response;
  if (auth.session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(auth.session);
  ctx.setActionName('admin_ai_review_list');
  const { items, setupRequired } = await listFlaggedAiRows(50);
  return NextResponse.json(
    { ok: true, setupRequired, items: items.map(toListItem) },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
});

/**
 * POST /api/admin/ai-review  { id, action: 'approve' | 'edit' | 'block', edit?: { name, brand, per100g } }
 *  approve: the values are right (as on the product): trusted, copied to the catalog
 *  edit:    corrected values are saved and trusted
 *  block:   hidden from every user
 */
export const POST = withTelemetryHandler('/api/admin/ai-review', async (request: NextRequest, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    ctx.setErrorCode('CSRF_REJECTED', 'מקור בקשה לא מורשה');
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) return auth.response;
  if (auth.session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(auth.session);
  ctx.setActionName('admin_ai_review_decide');

  let body: { id?: unknown; action?: unknown; edit?: Record<string, unknown> } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }
  const id = String(body.id ?? '');
  const action = String(body.action ?? '') as AiReviewAction;
  if (!/^ai-(\d{13,14}|q[0-9a-f]{8})-\d{1,3}$/.test(id) || !['approve', 'edit', 'block'].includes(action)) {
    return NextResponse.json({ error: 'בקשה לא תקינה' }, { status: 400 });
  }

  let edit: { name?: string; brand?: string; per100g?: MacroTargets } | undefined;
  if (action === 'edit') {
    const e = (body.edit ?? {}) as Record<string, unknown>;
    const p = (e.per100g ?? {}) as Record<string, unknown>;
    const num = (v: unknown) => sanitizeNumber(v, 0, 1000, NaN);
    const per100g: MacroTargets = {
      calories: Math.round(num(p.calories)),
      protein: Math.round(num(p.protein) * 10) / 10,
      carbs: Math.round(num(p.carbs) * 10) / 10,
      fat: Math.round(num(p.fat) * 10) / 10,
    };
    if (![per100g.calories, per100g.protein, per100g.carbs, per100g.fat].every((n) => Number.isFinite(n))) {
      return NextResponse.json({ error: 'ערכים תזונתיים חסרים או לא תקינים' }, { status: 400 });
    }
    const name = sanitizeText(String(e.name ?? ''), 120);
    if (name.length < 2) {
      return NextResponse.json({ error: 'שם המוצר חסר' }, { status: 400 });
    }
    edit = { name, brand: sanitizeText(String(e.brand ?? ''), 60), per100g };
  }

  const res = await reviewAiRow(id, action, { id: auth.session.id }, edit);
  if (!res.ok) {
    const status = res.code === 'not_found' ? 404 : res.code === 'save_failed' ? 500 : 400;
    return NextResponse.json({ error: res.message, code: res.code }, { status });
  }
  return NextResponse.json({ ok: true, item: { id: res.row.id, reviewStatus: res.row.reviewStatus ?? null, trusted: res.row.trusted } });
});
