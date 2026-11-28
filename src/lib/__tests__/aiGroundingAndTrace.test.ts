import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPostGroundingSanityChecks,
  groundAndNormalizeAiItemsWithAudit,
  inspectBeverageOrWaterGuard,
  scoreCatalogMatch,
} from '../aiFoodGrounding';
import {
  buildGroundingTraceSteps,
  capTraceForensicsPayload,
  summarizeGeminiPromptParts,
} from '../aiTraceDiagnostics';
import type { FoodCatalogItem, LoggedFoodItem } from '@/types/nutrition';

describe('Zero/Low-Calorie Beverage Guard & Grounding Anti-Hijack', () => {
  it('detects plain water and pure herbal tea without false-triggering on פיתה or caloric drinks', () => {
    assert.equal(inspectBeverageOrWaterGuard('מים חמים', 100).kind, 'water');
    assert.equal(inspectBeverageOrWaterGuard('מי ברז / סודה', 250).kind, 'water');
    assert.equal(
      inspectBeverageOrWaterGuard('חליטת תה ירוק תפוח וקינמון ויסוצקי (ללא סוכר)', 240).kind,
      'zero_drink'
    );
    assert.equal(inspectBeverageOrWaterGuard('פיתה מחיטה מלאה', 80).kind, 'none');
    assert.equal(inspectBeverageOrWaterGuard('תה עם חלב ודבש', 240).kind, 'none');
    assert.equal(
      inspectBeverageOrWaterGuard('קפה נמס מגורען פלטינום ברזיל עלית', 5).kind,
      'none'
    );
    assert.equal(
      inspectBeverageOrWaterGuard('טחינה מוכנה (מתובלת עם מים ולימון)', 20).kind,
      'none'
    );
  });

  it('never matches מים חמים or תה ירוק to prepared-tahini even under semantic DB pool', () => {
    const tahini: FoodCatalogItem = {
      id: 'prepared-tahini',
      name: 'טחינה מוכנה (מתובלת עם מים ולימון)',
      category: 'שומנים בריאים',
      per100g: { calories: 330, protein: 11, carbs: 6, fat: 29 },
      units: [{ label: 'כף', grams: 20 }],
      source: 'local',
    };

    const scoreWater = scoreCatalogMatch(
      'מים חמים',
      tahini,
      { calories: 0, protein: 0, carbs: 0, fat: 0 },
      false,
      true,
      true
    );
    assert.equal(scoreWater, 0);

    const scoreTea = scoreCatalogMatch(
      'תה ירוק חליטה',
      tahini,
      { calories: 1, protein: 0, carbs: 0.2, fat: 0 },
      false,
      true,
      true
    );
    assert.equal(scoreTea, 0);
  });

  it('prevents Hebrew short-word substring bugs (מים inside חמים/לחמים) and enforces <30 kcal ceiling', () => {
    const breadItem: FoodCatalogItem = {
      id: 'bread-x',
      name: 'לחמים מחיטה מלאה',
      category: 'דגנים',
      per100g: { calories: 250, protein: 9, carbs: 45, fat: 3 },
      units: [{ label: 'פרוסה', grams: 35 }],
      source: 'local',
    };

    assert.equal(
      scoreCatalogMatch(
        'מאכל חמים',
        breadItem,
        { calories: 40, protein: 2, carbs: 5, fat: 1 },
        false,
        true,
        true
      ),
      0
    );

    // Non-beverage 5 kcal item must NOT match a 180 kcal candidate
    const sugaryItem: FoodCatalogItem = {
      id: 'condiment-hi',
      name: 'מיונז לייט שום',
      category: 'רטבים',
      per100g: { calories: 180, protein: 1, carbs: 6, fat: 17 },
      units: [{ label: 'כף', grams: 15 }],
      source: 'local',
    };
    assert.equal(
      scoreCatalogMatch(
        'מיונז לייט שום',
        sugaryItem,
        { calories: 5, protein: 0, carbs: 1, fat: 0 },
        false,
        false,
        false
      ),
      0
    );
  });

  it('clamps hallucinated 330 kcal hot water inside composite נס קפה עם חלב and records anomaly audit', async () => {
    const hallucinatedCoffee: LoggedFoodItem = {
      id: 'coffee-parent',
      name: 'נס קפה עם חלב',
      unitLabel: 'כוס (275 גרם)',
      quantity: 1,
      grams: 275,
      macros: { calories: 437, protein: 16.7, carbs: 14.4, fat: 34.1 },
      source: 'ai-text',
      components: [
        {
          id: 'c1',
          name: 'חלב תנובה 3%',
          unitLabel: '170 גרם',
          quantity: 1,
          grams: 170,
          per100g: { calories: 60, protein: 3.3, carbs: 4.8, fat: 3 },
          macros: { calories: 102, protein: 5.6, carbs: 8.2, fat: 5.1 },
          source: 'ai-text',
        },
        {
          id: 'c2',
          name: 'קפה נמס מגורען פלטינום ברזיל עלית',
          unitLabel: '5 גרם',
          quantity: 1,
          grams: 5,
          per100g: { calories: 100, protein: 2, carbs: 4, fat: 0 },
          macros: { calories: 5, protein: 0.1, carbs: 0.2, fat: 0 },
          source: 'ai-text',
        },
        {
          id: 'c3',
          name: 'מים חמים',
          unitLabel: '100 גרם',
          quantity: 1,
          grams: 100,
          per100g: { calories: 330, protein: 11, carbs: 6, fat: 29 },
          macros: { calories: 330, protein: 11, carbs: 6, fat: 29 },
          source: 'ai-text',
        },
      ],
    };

    const res = await groundAndNormalizeAiItemsWithAudit([hallucinatedCoffee]);
    assert.equal(res.hasAnomalies, true);
    assert.equal(res.items.length, 1);

    const waterComp = res.items[0].components?.find((c) => c.name === 'מים חמים');
    assert.ok(waterComp);
    assert.equal(waterComp.macros.calories, 0);
    assert.equal(waterComp.macros.fat, 0);
    assert.equal(res.items[0].macros.calories, 107);

    const waterDecision = res.decisions.find((d) => d.itemName === 'מים חמים');
    assert.ok(waterDecision);
    assert.equal(waterDecision.source, 'sanity_clamp');
    assert.equal(waterDecision.calorieDeltaPer100g, -330);
    assert.equal(waterDecision.isAnomalousDrift, true);

    const directSanity = applyPostGroundingSanityChecks([hallucinatedCoffee]);
    assert.equal(directSanity.adjustments.length, 1);
    assert.equal(directSanity.items[0].macros.calories, 107);
  });
});

describe('AI Trace Forensics Summarizer & Size Guard', () => {
  it('captures verbatim prompt text parts while replacing binary image payloads cleanly', () => {
    const parts = [
      { text: 'System instruction line 1\nSystem line 2' },
      { text: 'רשימת המאכלים והפירוט שכתב המתאמן:\n"תה ירוק"' },
      { text: 'תמונה 1: זווית כללית' },
      { inlineData: { mimeType: 'image/jpeg', data: 'A'.repeat(4096) } },
    ];
    const summarized = summarizeGeminiPromptParts(parts, [
      {
        hash: 'img1234',
        angle: 'unset',
        angleLabel: 'זווית כללית',
        mimeType: 'image/jpeg',
        base64Length: 4096,
      },
    ]);

    assert.equal(summarized.sentPromptParts.length, 4);
    assert.equal(summarized.sentPromptParts[0].kind, 'system');
    assert.equal(summarized.sentPromptParts[1].kind, 'user_text');
    assert.equal(summarized.sentPromptParts[1].text?.includes('תה ירוק'), true);
    assert.equal(summarized.sentPromptParts[3].kind, 'image');
    assert.equal(summarized.sentPromptParts[3].imageMeta?.hash, 'img1234');
    assert.equal(summarized.sentPromptParts[3].text, undefined);
  });

  it('caps oversized forensics JSON payloads cleanly while retaining grounding audit and steps', () => {
    const huge = capTraceForensicsPayload({
      rawGeminiResponseText: 'X'.repeat(50_000),
      rawGeminiParsedJson: { hugeArray: Array.from({ length: 5000 }, (_, i) => `item-${i}-${'z'.repeat(40)}`) },
      sentPromptParts: [
        {
          index: 0,
          kind: 'system',
          label: 'System',
          charCount: 12000,
          text: 'S'.repeat(12000),
        },
        {
          index: 1,
          kind: 'user_text',
          label: 'User',
          charCount: 15,
          text: 'שתיתי תה',
        },
      ],
      groundingDecisions: [
        {
          path: '0',
          itemName: 'מים חמים',
          grams: 100,
          source: 'sanity_clamp',
          geminiPer100g: { calories: 330, protein: 11, carbs: 6, fat: 29 },
          finalPer100g: { calories: 0, protein: 0, carbs: 0, fat: 0 },
          calorieDeltaPer100g: -330,
          isAnomalousDrift: true,
        },
      ],
    });

    assert.equal(huge.rawGeminiResponseTruncated, true);
    assert.equal(huge.groundingDecisions?.length, 1);
    assert.equal(huge.sentPromptParts?.[1].text, 'שתיתי תה');
    assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') <= 150_000);

    const steps = buildGroundingTraceSteps(huge.groundingDecisions!, ['מים חמים: אופס']);
    assert.equal(steps.some((s) => s.stage === 'grounding' && s.status === 'warn'), true);
    assert.equal(steps.some((s) => s.stage === 'sanity_guard' && s.status === 'warn'), true);
  });
});
