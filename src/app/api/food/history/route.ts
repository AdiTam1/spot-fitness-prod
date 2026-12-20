import { NextRequest, NextResponse } from 'next/server';
import { MAX_UNIT_GRAMS } from '@/lib/itemLimits';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { checkRateLimit, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import {
  assertAllowedScraperUrl,
  isValidMacroSet,
  normalizeFoodKey,
  roundMacros,
} from '@/lib/scrapers/helpers';
import { getUserFoodHistorySql, recordUserFoodHistorySql } from '@/lib/supabase';
import { resolveHistoryOwner } from '@/lib/foodHistoryOwner';
import { FoodCatalogItem, FoodUnit } from '@/types/nutrition';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

export const GET = withTelemetryHandler('/api/food/history', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);
  ctx.setActionName('history_list');

  const rl = checkRateLimit(`food-history-read:${session.id}`, 60, 60);
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'מגבלת קריאות היסטוריה');
    return NextResponse.json({ error: 'נסה שוב בעוד מספר שניות' }, { status: 429 });
  }

  // A coach (or admin) adding food for a trainee reads that trainee's history, not their own.
  const target = await resolveHistoryOwner(session, request.nextUrl.searchParams.get('traineeId'));
  if (!target.ok) {
    ctx.setErrorCode(target.code, target.error);
    return NextResponse.json({ error: target.error }, { status: target.status });
  }
  const { items, tableReady } = await getUserFoodHistorySql(target.userId, 80);
  return NextResponse.json({ items, tableReady }, { headers: { 'Cache-Control': 'private, no-store' } });
});



const ALLOWED_SOURCES = new Set(['local', 'moh', 'openfoodfacts', 'scraper', 'custom']);

interface IncomingHistoryEntry {
  item: FoodCatalogItem;
  actionKind?: 'picked' | 'barcode' | 'logged';
  lastUnitLabel?: string;
  lastGrams?: number;
}

export const POST = withTelemetryHandler('/api/food/history', async (request: NextRequest, ctx) => {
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
  ctx.setActionName('history_record');

  const rl = checkRateLimit(`food-history-write:${session.id}`, 45, 60);
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'מגבלת עדכון היסטוריה');
    return NextResponse.json({ error: 'בקשות רבות מדי. המתן רגע.' }, { status: 429 });
  }

  try {
    const body = (await request.json()) as {
      traineeId?: string;
      entries?: IncomingHistoryEntry[];
      item?: FoodCatalogItem;
      actionKind?: 'picked' | 'barcode' | 'logged';
      lastUnitLabel?: string;
      lastGrams?: number;
    };

    const rawEntries: IncomingHistoryEntry[] = Array.isArray(body?.entries)
      ? body.entries
      : body?.item
      ? [
          {
            item: body.item,
            actionKind: body.actionKind,
            lastUnitLabel: body.lastUnitLabel,
            lastGrams: body.lastGrams,
          },
        ]
      : [];

    const mapped = rawEntries
      .slice(0, 20)
      .map((entry) => {
        try {
          const it = entry?.item;
          if (!it?.name || !it?.per100g) return null;
          const per100g = roundMacros(it.per100g);
          if (!isValidMacroSet(per100g)) return null;

          const cleanName = sanitizeText(it.name, 180);
          if (!cleanName) return null;

          const barcode =
            typeof it.barcode === 'string'
              ? it.barcode.replace(/[^0-9]/g, '').slice(0, 20) || undefined
              : undefined;
          const catalogId = it.id ? sanitizeText(it.id, 120) : undefined;
          const foodKey =
            catalogId ||
            (barcode ? `bc-${barcode}` : `nm-${normalizeFoodKey(cleanName)}-${per100g.calories}`);

          const safeUnits: FoodUnit[] = Array.isArray(it.units)
            ? it.units
                .slice(0, 8)
                .filter(
                  (u) =>
                    u &&
                    typeof u.label === 'string' &&
                    Number.isFinite(Number(u.grams)) &&
                    Number(u.grams) > 0 &&
                    Number(u.grams) <= MAX_UNIT_GRAMS
                )
                .map((u) => ({
                  label: sanitizeText(u.label, 60),
                  grams: Math.round(Number(u.grams)),
                }))
            : [{ label: '100 גרם', grams: 100 }];

          let safeSourceUrl: string | undefined;
          if (it.sourceUrl) {
            try {
              safeSourceUrl = assertAllowedScraperUrl(it.sourceUrl, it.sourceSiteId).toString();
            } catch {
              safeSourceUrl = undefined;
            }
          }

          let safeImageUrl: string | undefined;
          if (typeof it.imageDataUrl === 'string') {
            const trimmedImg = it.imageDataUrl.trim();
            if (
              (/^https:\/\//i.test(trimmedImg) || trimmedImg.startsWith('/api/media/view?path=')) &&
              trimmedImg.length <= 500
            ) {
              safeImageUrl = trimmedImg;
            }
          }

          return {
            foodKey,
            catalogId,
            name: cleanName,
            brand: it.brand ? sanitizeText(it.brand, 100) : undefined,
            category: sanitizeText(it.category || 'מאגר מוצרים', 100),
            barcode,
            per100g,
            units: safeUnits.length > 0 ? safeUnits : [{ label: '100 גרם', grams: 100 }],
            lastUnitLabel: entry.lastUnitLabel ? sanitizeText(entry.lastUnitLabel, 80) : undefined,
            lastGrams:
              entry.lastGrams && Number.isFinite(entry.lastGrams)
                ? Math.max(1, Math.min(5000, Math.round(entry.lastGrams)))
                : undefined,
            source: ALLOWED_SOURCES.has(String(it.source)) ? it.source : 'local',
            sourceSiteId:
              typeof it.sourceSiteId === 'string' && /^[a-z0-9_-]{1,40}$/i.test(it.sourceSiteId)
                ? it.sourceSiteId
                : undefined,
            sourceSiteName: it.sourceSiteName ? sanitizeText(it.sourceSiteName, 80) : undefined,
            sourceUrl: safeSourceUrl,
            imageUrl: safeImageUrl,
            actionKind:
              entry.actionKind === 'barcode' || entry.actionKind === 'logged'
                ? entry.actionKind
                : ('picked' as const),
          };
        } catch {
          // one malformed entry must not fail the whole batch
          return null;
        }
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    // a coach logging food for a trainee records it in that trainee's history
    const target = await resolveHistoryOwner(session, body?.traineeId);
    if (!target.ok) {
      ctx.setErrorCode(target.code, target.error);
      return NextResponse.json({ error: target.error }, { status: target.status });
    }

    if (mapped.length === 0) {
      return NextResponse.json({ ok: true, savedCount: 0 });
    }

    const res = await recordUserFoodHistorySql(target.userId, mapped);
    return NextResponse.json(res);
  } catch {
    ctx.setErrorCode('HISTORY_SAVE_ERR', 'שגיאה בשמירת היסטוריית מזון');
    return NextResponse.json({ error: 'שגיאה בשמירת היסטוריית מזון' }, { status: 500 });
  }
});
