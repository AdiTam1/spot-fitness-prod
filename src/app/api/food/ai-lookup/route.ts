import { NextRequest, NextResponse } from 'next/server';
import { isBarcodeQuery, isGtinLength, normalizeBarcodeInput } from '@/lib/barcode';
import {
  aiKeyForBarcode,
  aiKeyForText,
  aiRowToCatalogItem,
  confirmAiBarcodeRow,
  getAiLookup,
  isAiLookupFresh,
  listAiRows,
  saveAiRows,
  setAiLookup,
  type AiKey,
} from '@/lib/aiBarcodeStore';
import { scheduleAiLookupTrace } from '@/lib/aiLookupTrace';
import { getBarcodeIdentity, identityForClient, queueBarcodeIdentity } from '@/lib/barcodeIdentities';
import { identityHintFromResult, resolveBarcodeWithAi, resolveTextWithAi, type AiResolveResult } from '@/lib/barcodeAi';
import { findExactBarcodeMatchesDb } from '@/lib/barcodeSearchServer';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { consumeRoleRateLimit } from '@/lib/roleRateLimit';
import { checkRateLimit, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { isValidMacroSet } from '@/lib/scrapers/helpers';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';
import type { FoodCatalogItem } from '@/types/nutrition';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
// A web-grounded AI call can take 20-40 s; the search route stays fast because this is a separate request.
export const maxDuration = 60;

export type AiLookupStatus =
  | 'found'
  | 'cached'
  | 'not_needed'
  | 'no_data'
  | 'error'
  | 'quota'
  | 'disabled';

// Two users asking about the same unknown barcode/text at once must cost one AI call, not two.
const inflight = new Map<string, Promise<AiResolveResult>>();

function json(status: AiLookupStatus, items: FoodCatalogItem[] = [], extra: Record<string, unknown> = {}) {
  return NextResponse.json({ status, items, ...extra });
}

/**
 * GET /api/food/ai-lookup?code=<barcode>  or  ?q=<free text>
 * Resolves a product with the web-grounded AI (once per barcode/text, cached for everyone).
 * Never throws at the client: every outcome is a `status`.
 */
export const GET = withTelemetryHandler('/api/food/ai-lookup', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);

  const params = new URL(request.url).searchParams;
  const rawCode = params.get('code');
  let key: AiKey | null;
  let barcode: string | null = null;
  if (rawCode !== null) {
    barcode = normalizeBarcodeInput(rawCode);
    key = barcode && isGtinLength(barcode) ? aiKeyForBarcode(barcode) : null;
    ctx.setActionName('ai_lookup_barcode');
  } else {
    const q = sanitizeText(params.get('q') || '', 80);
    // A barcode-looking text belongs to the barcode path.
    key = isBarcodeQuery(q) ? null : aiKeyForText(q);
    ctx.setActionName('ai_lookup_text');
  }
  if (!key) {
    ctx.setErrorCode('INVALID_QUERY', 'שאילתה לא תקינה');
    return NextResponse.json({ error: 'שאילתה לא תקינה' }, { status: 400 });
  }

  // 1. A complete product with this barcode is already known: nothing to resolve.
  if (barcode) {
    const exact = await findExactBarcodeMatchesDb(session, barcode);
    if (exact.some((i) => !i.incomplete && isValidMacroSet(i.per100g))) {
      return json('not_needed');
    }
  }

  // 2. Earlier AI answers (shared by all users).
  const allRows = await listAiRows(key, { includeBlocked: true });
  const rows = allRows.filter((r) => !r.trusted && r.reviewStatus !== 'blocked');
  if (rows.length > 0) {
    return json('cached', rows.map(aiRowToCatalogItem));
  }
  // An admin blocked what the AI found: do not ask the model again for the same thing.
  if (allRows.some((r) => r.reviewStatus === 'blocked')) {
    return json('no_data');
  }
  const prev = await getAiLookup(key);
  if (isAiLookupFresh(prev)) {
    if (prev!.status === 'no_data' && barcode) {
      const known = await getBarcodeIdentity(barcode);
      return json('no_data', [], known ? { identity: identityForClient(known) } : {});
    }
    return json(prev!.status === 'no_data' ? 'no_data' : 'error');
  }

  // 3. Quota: per product (not per meal), generous, persisted per role.
  const rl = await consumeRoleRateLimit(session, 'ai_product_lookup');
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'מכסת זיהוי AI');
    return json('quota', [], { message: rl.messageHe });
  }

  // 4. Ask the model (single flight per key). A barcode we know by name is searched by name + barcode.
  const identity = key.kind === 'barcode' ? await getBarcodeIdentity(key.barcode as string) : null;
  const startedAt = Date.now();
  let pending = inflight.get(key.lookupKey);
  const isOwner = !pending; // only the request that really asks the model writes the trace
  if (!pending) {
    pending = (key.kind === 'barcode'
      ? resolveBarcodeWithAi(key.barcode as string, identity)
      : resolveTextWithAi(key.queryKey as string)
    ).finally(() => inflight.delete(key.lookupKey));
    inflight.set(key.lookupKey, pending);
  }
  const result = await pending;
  ctx.setAiUsage({
    diag: {
      kind: `ai_lookup_${key.kind}`,
      outcome: result.outcome,
      candidates: result.candidates.length,
      sourced: result.candidates.filter((c) => c.confidence === 'sourced').length,
      model: result.model,
      reason: result.reason,
      ms: Date.now() - startedAt,
    },
  });

  const trace = (responseStatus: string, savedIds: string[] = []) => {
    if (!isOwner) return;
    scheduleAiLookupTrace({
      requestId: ctx.requestId,
      session: { id: session.id, name: session.name, role: session.role },
      key,
      startedAt,
      result,
      cachedRows: 0,
      previousLookupStatus: prev?.status ?? null,
      quota: {
        allowed: true,
        remainingMinute: rl.remainingMinute,
        remainingHour: rl.remainingHour,
        remainingDay: rl.remainingDay,
      },
      savedIds,
      identity,
      responseStatus,
    });
  };

  if (result.outcome === 'disabled') {
    return json('disabled');
  }
  if (result.outcome === 'error') {
    await setAiLookup(key, 'error', result.reason);
    trace('error');
    return json('error');
  }
  if (result.outcome === 'no_data') {
    await setAiLookup(key, 'no_data');
    trace('no_data');
    // Nothing usable, but the model may have identified the product: keep the name as a hint (no nutrition values).
    const hint = key.kind === 'barcode' ? identityHintFromResult(result) : null;
    if (hint && barcode) {
      queueBarcodeIdentity({
        barcode,
        name: hint.name,
        brand: hint.brand,
        sizeText: hint.sizeText,
        sourceUrl: hint.sourceUrl,
        source: 'ai_lookup',
      });
      return json('no_data', [], {
        identity: { name: hint.name, ...(hint.brand ? { brand: hint.brand } : {}), ...(hint.sizeText ? { sizeText: hint.sizeText } : {}), sources: ['ai_lookup'] },
      });
    }
    return json('no_data');
  }

  const saved = await saveAiRows(
    key,
    result.candidates.map((c) => ({ ...c, model: result.model, createdBy: session.id }))
  );
  await setAiLookup(key, 'found');
  // A concurrent request may already have stored the same rows: answer from storage.
  const stored = saved.length > 0 ? saved : (await listAiRows(key)).filter((r) => !r.trusted);
  trace('found', saved.map((r) => r.id));
  return json('found', stored.map(aiRowToCatalogItem));
});

/** A user accepted an AI product (added it to a meal): counts toward trusting it. */
export const POST = withTelemetryHandler('/api/food/ai-lookup', async (request: NextRequest, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    ctx.setErrorCode('CSRF_REJECTED', 'מקור בקשה לא מורשה');
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);
  ctx.setActionName('ai_lookup_confirm');

  const rl = checkRateLimit(`ai-lookup-confirm:${session.id}`, 60, 60);
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'מגבלת אישורים');
    return NextResponse.json({ error: 'בקשות רבות מדי. המתן רגע.' }, { status: 429 });
  }

  let id = '';
  try {
    id = String(((await request.json()) as { id?: unknown })?.id ?? '');
  } catch {
    id = '';
  }
  if (!/^ai-(\d{13,14}|q[0-9a-f]{8})-\d{1,3}$/.test(id)) {
    return NextResponse.json({ error: 'מזהה לא תקין' }, { status: 400 });
  }
  const res = await confirmAiBarcodeRow(id, { id: session.id, role: session.role });
  if (!res.found) {
    return NextResponse.json({ error: 'המוצר לא נמצא' }, { status: 404 });
  }
  return NextResponse.json({ ok: true, trusted: res.trusted, newlyTrusted: res.newlyTrusted, confirmations: res.confirmations });
});
