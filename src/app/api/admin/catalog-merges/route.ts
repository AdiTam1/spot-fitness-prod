import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { getMerge, listMerges, markMerge, supabaseUndoDeps, undoCatalogMerge } from '@/lib/catalogMergeLog';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * GET /api/admin/catalog-merges?status=applied|confirmed|undone&offset=0&limit=10[&q=search]
 * Admin only. Duplicate merges (a price-page product folded into its nutrition-page row) to review.
 */
export const GET = withTelemetryHandler('/api/admin/catalog-merges', async (request: NextRequest, ctx) => {
  ctx.setActionName('catalog_merges_list');
  const session = getSessionFromRequest(request);
  if (!session || session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(session);
  const sp = new URL(request.url).searchParams;
  const out = await listMerges({
    status: sp.get('status') || undefined,
    limit: Number(sp.get('limit')) || 10,
    offset: Number(sp.get('offset')) || 0,
    q: sp.get('q') || undefined,
  });
  return NextResponse.json(out);
});

/**
 * POST /api/admin/catalog-merges
 *  { action: 'confirm', id }  -> the merge is right, stop asking
 *  { action: 'undo', id }     -> restore both rows as they were; the importer never merges that pair again
 */
export const POST = withTelemetryHandler('/api/admin/catalog-merges', async (request: NextRequest, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }
  const session = getSessionFromRequest(request);
  if (!session || session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(session);

  let body: { action?: string; id?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'גוף הבקשה אינו תקין' }, { status: 400 });
  }
  ctx.setActionName(`catalog_merge_${body.action || 'unknown'}`);
  const id = sanitizeText(body.id || '', 300);
  if (!id) return NextResponse.json({ error: 'חסר מזהה איחוד' }, { status: 400 });
  ctx.setPendingAudit({ category: 'admin', action: `catalog_merge_${body.action || 'unknown'}`, metadata: { id } });

  const entry = await getMerge(id);
  if (!entry) return NextResponse.json({ error: 'האיחוד לא נמצא' }, { status: 404 });

  if (body.action === 'confirm') {
    if (entry.status !== 'applied') return NextResponse.json({ error: 'האיחוד כבר טופל' }, { status: 409 });
    const ok = await markMerge(id, ['applied'], 'confirmed', session.id);
    return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'האיחוד כבר טופל' }, { status: 409 });
  }

  if (body.action === 'undo') {
    // An already confirmed merge can still be undone; an undone one cannot.
    if (entry.status === 'undone') return NextResponse.json({ error: 'האיחוד כבר בוטל' }, { status: 409 });
    const deps = await supabaseUndoDeps();
    if (!deps) return NextResponse.json({ error: 'מסד הנתונים אינו מוגדר' }, { status: 500 });
    const res = await undoCatalogMerge(entry, deps);
    if (!res.ok) {
      return NextResponse.json({ error: `ביטול האיחוד נכשל (אפשר לנסות שוב): ${res.error ?? ''}` }, { status: 500 });
    }
    await markMerge(id, ['applied', 'confirmed'], 'undone', session.id);
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'פעולה לא מוכרת' }, { status: 400 });
});
