import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { checkRateLimit, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { enrichCatalogItemFromSourceUrl } from '@/lib/scrapers/israeliScrapers';
import { persistCatalogItemsToDb } from '@/lib/scrapers/scraperStore';
import { lazySyncCatalogItemImage } from '@/lib/catalogImageSync';
import { fetchFoodCatalogItemByIdSql } from '@/lib/supabase';
import { assertAllowedScraperUrl, isValidMacroSet } from '@/lib/scrapers/helpers';
import { FoodCatalogItem } from '@/types/nutrition';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';

/**
 * מעשיר מוצר מה-DB בהעשרה מהירה לפי כתובת המקור המאומתת שלו בלבד (DB-First + הגנת SSRF),
 * ומעדכן את הטבלה ברקע לשימוש עתידי מיידי.
 */
export const POST = withTelemetryHandler('/api/food/enrich', async (request: NextRequest, ctx) => {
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
  ctx.setActionName('enrich_product');

  const rl = checkRateLimit(`food-enrich:${session.id}`, 15, 60);
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'חריגה ממכסת העשרת מוצרים');
    return NextResponse.json(
      { error: 'בוצעו יותר מדי בקשות העשרה. המתן כדקה.' },
      { status: 429 }
    );
  }

  try {
    const body = (await request.json()) as {
      item?: FoodCatalogItem;
      itemId?: string;
      name?: string;
      sourceUrl?: string;
      sourceSiteId?: FoodCatalogItem['sourceSiteId'];
    };
    const rawId = sanitizeText(body?.itemId || body?.item?.id || '', 120);
    const rawName = sanitizeText(body?.name || body?.item?.name || '', 180);
    if (!rawId || (!rawName && !body?.itemId)) {
      return NextResponse.json({ item: body?.item || null, improved: false });
    }
    // AI-resolved products (ai_barcode_products) are not catalog rows: the fallback below would rebuild one from
    // its name with zero nutrition values and the client would show those zeros. Nothing to enrich here.
    if (/^ai-/.test(rawId)) {
      return NextResponse.json({ item: null, improved: false });
    }

    // עדיפות לשליפת המוצר וה-source_url האמין מה-DB במקום לסמוך על הלקוח (וגם חוסך שליחת אובייקט מלא מהלקוח!)
    const dbItem = await fetchFoodCatalogItemByIdSql(rawId);
    const clientFallback: FoodCatalogItem | null =
      body?.item ||
      (rawName
        ? {
            id: rawId,
            name: rawName,
            category: 'מאגר מוצרים',
            per100g: { calories: 0, protein: 0, carbs: 0, fat: 0 },
            units: [{ label: '100 גרם', grams: 100 }],
            source: 'local',
            sourceUrl: body?.sourceUrl,
            sourceSiteId: body?.sourceSiteId,
          }
        : null);
    const targetItem: FoodCatalogItem | null = dbItem?.sourceUrl
      ? dbItem
      : clientFallback || dbItem;

    if (!targetItem || !targetItem.sourceUrl) {
      return NextResponse.json({ item: targetItem, improved: false });
    }

    // אימות SSRF מוקדם גם אם המקור זמני וטרם נשמר ב-DB
    try {
      assertAllowedScraperUrl(targetItem.sourceUrl, targetItem.sourceSiteId);
    } catch (ssrfErr) {
      const reason = ssrfErr instanceof Error ? ssrfErr.message : 'כתובת מקור נחסמה';
      ctx.setErrorCode('SSRF_BLOCKED', reason);
      ctx.recordAudit({
        category: 'auth',
        action: 'food_enrich_ssrf_blocked',
        status: 'denied',
        metadata: {
          itemId: rawId.slice(0, 100),
          reason,
        },
      });
      return NextResponse.json(
        { error: 'כתובת המקור להעשרה אינה מאושרת מטעמי אבטחה' },
        { status: 403 }
      );
    }

    const enriched = await enrichCatalogItemFromSourceUrl(targetItem);
    const improved =
      Boolean(enriched.barcode && !targetItem.barcode) ||
      Boolean(enriched.sourceImageUrl && !targetItem.imageDataUrl) ||
      (enriched.units?.length || 0) > (targetItem.units?.length || 0);

    if (improved && isValidMacroSet(enriched.per100g)) {
      try {
        waitUntil(
          persistCatalogItemsToDb([enriched])
            .then(() => lazySyncCatalogItemImage(enriched))
            .catch(() => undefined)
        );
      } catch {
        // ignore outside Vercel lifecycle
      }
    }

    return NextResponse.json({ item: enriched, improved });
  } catch {
    ctx.setErrorCode('ENRICH_ERROR', 'שגיאה בהעשרת פרטי מוצר');
    return NextResponse.json({ error: 'שגיאה בהעשרת פרטי מוצר' }, { status: 500 });
  }
});
