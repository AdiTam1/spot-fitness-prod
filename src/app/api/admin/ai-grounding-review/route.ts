import { NextRequest, NextResponse } from 'next/server';
import { loadRecentGroundingDecisions } from '@/lib/aiTracing';
import { summarizeGroundingDecisions } from '@/lib/aiGroundingStats';
import {
  blockCatalogRow,
  listCatalogBlocks,
  unblockCatalogRow,
} from '@/lib/catalogGroundingBlocks';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

const CATALOG_ID_RE = /^[A-Za-z0-9:_.\-]{1,160}$/;

/**
 * GET /api/admin/ai-grounding-review
 * Admin only: catalog rows the grounding refused or that drifted most in recent AI traces, with their blocked
 * state, plus the current block list. Loaded when the tab opens (no polling).
 */
export const GET = withTelemetryHandler('/api/admin/ai-grounding-review', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request, { touchLastSeen: false });
  if (!auth.ok) return auth.response;
  if (auth.session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(auth.session);
  ctx.setActionName('admin_ai_grounding_review_list');
  try {
    const [decisions, blocks] = await Promise.all([loadRecentGroundingDecisions(250), listCatalogBlocks()]);
    const blockedSet = new Set(blocks.blocks.map((b) => b.catalogId));
    const stats = summarizeGroundingDecisions(decisions.perTrace);
    return NextResponse.json(
      {
        ok: true,
        setupRequired: blocks.setupRequired,
        tracesSetupRequired: Boolean(decisions.setupRequired),
        rows: stats.worstRows.map((r) => ({ ...r, blocked: blockedSet.has(r.catalogId) })),
        blocks: blocks.blocks,
        totals: {
          items: stats.items,
          replacedByCatalog: stats.replacedByCatalog,
          needsReview: stats.needsReview,
        },
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch {
    ctx.setErrorCode('AI_GROUNDING_REVIEW_FAILED', 'טעינת שורות הקטלוג נכשלה');
    return NextResponse.json({ error: 'טעינת שורות הקטלוג נכשלה' }, { status: 500 });
  }
});

/** POST { catalogId, action: 'block' | 'unblock', name?, reason? } */
export const POST = withTelemetryHandler('/api/admin/ai-grounding-review', async (request: NextRequest, ctx) => {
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
  ctx.setActionName('admin_ai_grounding_review_decide');

  let body: { catalogId?: unknown; action?: unknown; name?: unknown; reason?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }
  const catalogId = String(body.catalogId ?? '');
  const action = String(body.action ?? '');
  if (!CATALOG_ID_RE.test(catalogId) || !['block', 'unblock'].includes(action)) {
    return NextResponse.json({ error: 'בקשה לא תקינה' }, { status: 400 });
  }
  const res =
    action === 'block'
      ? await blockCatalogRow({
          catalogId,
          name: sanitizeText(String(body.name ?? ''), 160),
          reason: sanitizeText(String(body.reason ?? ''), 200),
          blockedBy: auth.session.id,
        })
      : await unblockCatalogRow(catalogId);
  if (!res.ok) {
    return NextResponse.json(
      { error: res.message, code: res.code },
      { status: res.code === 'setup_required' ? 409 : 500 }
    );
  }
  return NextResponse.json({ ok: true });
});
