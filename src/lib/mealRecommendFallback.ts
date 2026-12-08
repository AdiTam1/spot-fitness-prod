import { sumMacros } from '@/data/israeliFoodCatalog';
import { resolveTraineeGoalMode } from '@/lib/aiTraineeContext';
import {
  AiMealSuggestionOption,
  DayType,
  LoggedFoodItem,
  MacroTargets,
  TraineeProfile,
} from '@/types/nutrition';

export interface SmartFallbackContext {
  slotRecommendedOptions?: string[];
  resolvedDayType?: DayType;
  tolerancePct?: number;
  resolvedMealName?: string;
}

interface DietaryFlags {
  vegan: boolean;
  vegetarian: boolean;
  noGluten: boolean;
  onlyYellowCheese: boolean;
  noDairy: boolean;
  noSoftDairy: boolean;
  noFish: boolean;
  noChicken: boolean;
  noEggs: boolean;
  noNuts: boolean;
  noSesame: boolean;
  noOats: boolean;
}

function optionConflictsWithDietaryFlags(
  optText: string,
  flags: DietaryFlags
): boolean {
  const lower = optText.toLowerCase();
  if (flags.noDairy) {
    if (/(חלב(?! שקדים| סויה| שיבולת)|גבינה|קוטג|יוגורט|דנונה|שמנת|מוצרלה|ריקוטה|חמאה|לאבנה|פרו|סקיר)/.test(lower)) {
      return true;
    }
  } else if (flags.noSoftDairy) {
    if (/(קוטג|יוגורט|דנונה|לאבנה|גבינה לבנה|שמנת|סקיר)/.test(lower)) {
      return true;
    }
  }
  if (flags.noEggs && /(ביצ|חבית|מקושקש|שקשוק|עין|קשה)/.test(lower)) {
    return true;
  }
  if (flags.noFish && /(דג|טונה|סלמון|דניס|מוסר|בקלה|אמנון|בורי)/.test(lower)) {
    return true;
  }
  if (flags.noChicken && /(עוף|חזה עוף|פרגית|בשר|בקר|הודו|שווארמה|קבב|קציצ|סטייק|המבורגר)/.test(lower)) {
    return true;
  }
  if (flags.noGluten && /(לחם|פיתה|לאפה|לחמנ|טוסט|פסטה|קוסקוס|בורקס|קרקר|קמח|טורטיה)/.test(lower)) {
    return true;
  }
  if (flags.noNuts && /(אגוז|שקד|בוטנ|חמאת בוטנים|קשיו|פיסטוק|פקאן|מלך)/.test(lower)) {
    return true;
  }
  if (flags.noSesame && /(טחינה|שומשום|חלבה)/.test(lower)) {
    return true;
  }
  if (flags.noOats && /(שיבולת שועל|קוואקר|דייסה)/.test(lower)) {
    return true;
  }
  return false;
}

const STAPLE_PARTS: Array<{
  re: RegExp;
  name: string;
  baseGrams: number;
  unitPrefix: string;
  macros: MacroTargets;
}> = [
  {
    re: /ביצ|חבית|מקושקש|שקשוק/,
    name: 'ביצים',
    baseGrams: 120,
    unitPrefix: '2 יחידות',
    macros: { calories: 172, protein: 15.1, carbs: 0.8, fat: 11.4 },
  },
  {
    re: /קוטג/,
    name: "קוטג' 3%-5%",
    baseGrams: 125,
    unitPrefix: 'חצי גביע',
    macros: { calories: 108, protein: 13.8, carbs: 2.0, fat: 5.0 },
  },
  {
    re: /יוגורט|דנונה|פרו|סקיר/,
    name: 'יוגורט חלבון PRO',
    baseGrams: 200,
    unitPrefix: 'גביע אחד',
    macros: { calories: 134, protein: 20, carbs: 11, fat: 1 },
  },
  {
    re: /גבינה צהובה|עמק/,
    name: 'גבינה צהובה לייט 9%',
    baseGrams: 50,
    unitPrefix: '2 פרוסות',
    macros: { calories: 103, protein: 15.5, carbs: 0.3, fat: 4.5 },
  },
  {
    re: /טונה/,
    name: 'טונה במים מסוננת',
    baseGrams: 112,
    unitPrefix: 'קופסה',
    macros: { calories: 125, protein: 29.1, carbs: 0, fat: 0.9 },
  },
  {
    re: /חזה עוף|עוף|פרגית|הודו/,
    name: 'חזה עוף צלוי',
    baseGrams: 140,
    unitPrefix: 'מנה',
    macros: { calories: 231, protein: 43.4, carbs: 0, fat: 5.0 },
  },
  {
    re: /סלמון|דג/,
    name: 'פילה סלמון / דג צלוי',
    baseGrams: 140,
    unitPrefix: 'מנה',
    macros: { calories: 260, protein: 30, carbs: 0, fat: 15 },
  },
  {
    re: /טופו/,
    name: 'טופו צלוי',
    baseGrams: 140,
    unitPrefix: 'מנה',
    macros: { calories: 175, protein: 19.6, carbs: 3.5, fat: 9 },
  },
  {
    re: /לחם|טוסט|פיתה|טורטיה|לחמנ/,
    name: 'לחם מלא פרוס',
    baseGrams: 64,
    unitPrefix: '2 פרוסות',
    macros: { calories: 150, protein: 6.7, carbs: 25.6, fat: 1.8 },
  },
  {
    re: /אורז/,
    name: 'אורז בסמטי מבושל',
    baseGrams: 150,
    unitPrefix: 'כוס מבושלת',
    macros: { calories: 195, protein: 4.0, carbs: 42.0, fat: 0.5 },
  },
  {
    re: /בטטה|תפוח אדמה/,
    name: 'בטטה אפויה',
    baseGrams: 160,
    unitPrefix: 'יחידה בינונית',
    macros: { calories: 144, protein: 3.2, carbs: 33.1, fat: 0.3 },
  },
  {
    re: /שיבולת שועל|קוואקר/,
    name: 'שיבולת שועל מלאה',
    baseGrams: 50,
    unitPrefix: 'חצי כוס',
    macros: { calories: 185, protein: 6.5, carbs: 31, fat: 3.4 },
  },
  {
    re: /בננה|תפוח|תות|פרי|פירות/,
    name: 'פרי טרי',
    baseGrams: 110,
    unitPrefix: 'מנה',
    macros: { calories: 82, protein: 1.0, carbs: 20, fat: 0.3 },
  },
  {
    re: /טחינה/,
    name: 'טחינה גולמית',
    baseGrams: 15,
    unitPrefix: 'כף',
    macros: { calories: 97, protein: 3.3, carbs: 1.7, fat: 8.7 },
  },
  {
    re: /אבוקדו/,
    name: 'אבוקדו טרי',
    baseGrams: 65,
    unitPrefix: 'חצי יחידה',
    macros: { calories: 104, protein: 1.3, carbs: 5.5, fat: 9.5 },
  },
  {
    re: /שקדים|אגוז|חמאת בוטנים/,
    name: 'שקדים / אגוזים טבעיים',
    baseGrams: 15,
    unitPrefix: 'מנה מדודה',
    macros: { calories: 88, protein: 3.1, carbs: 3.2, fat: 7.5 },
  },
];

function buildCoachRecommendedOptionItems(
  optText: string,
  targetCal: number,
  target: MacroTargets,
  tolerancePct: number
): LoggedFoodItem[] {
  const parts = optText
    .split(/\s*[+,|]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  const rawMatched: Array<{
    name: string;
    baseGrams: number;
    unitPrefix: string;
    macros: MacroTargets;
  }> = [];
  const usedStaples = new Set<string>();

  for (const part of parts) {
    const hit = STAPLE_PARTS.find((s) => s.re.test(part));
    if (hit && !usedStaples.has(hit.name)) {
      usedStaples.add(hit.name);
      rawMatched.push({
        name: part.length <= 50 ? part : hit.name,
        baseGrams: hit.baseGrams,
        unitPrefix: hit.unitPrefix,
        macros: hit.macros,
      });
    }
  }

  if (rawMatched.length === 0) {
    return [
      {
        id: `coach-opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: optText.slice(0, 120),
        unitLabel: 'מנה מותאמת לפי יעד המאמן',
        quantity: 1,
        grams: 200,
        macros: {
          calories: Math.round(targetCal),
          protein: Math.round((Number(target.protein) || 25) * 10) / 10,
          carbs: Math.round((Number(target.carbs) || 30) * 10) / 10,
          fat: Math.round((Number(target.fat) || 10) * 10) / 10,
        },
        source: 'ai-text',
      },
    ];
  }

  const baseSumCal = Math.max(
    1,
    rawMatched.reduce((sum, x) => sum + x.macros.calories, 0)
  );
  // Respect trainer's tolerance band; scale only when outside ±tolerancePct of target
  const minBand = targetCal * Math.max(0.5, 1 - tolerancePct / 100);
  const maxBand = targetCal * Math.min(1.5, 1 + tolerancePct / 100);
  const rawScale =
    baseSumCal >= minBand && baseSumCal <= maxBand ? 1 : targetCal / baseSumCal;
  const clampedScale = Math.max(0.5, Math.min(2.2, rawScale));

  return rawMatched.map((m, idx) => {
    const g = Math.max(10, Math.round(m.baseGrams * clampedScale));
    const ratio = g / m.baseGrams;
    return {
      id: `coach-opt-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      name: m.name,
      unitLabel: `${m.unitPrefix} (${g} גרם)`,
      quantity: 1,
      grams: g,
      macros: {
        calories: Math.round(m.macros.calories * ratio),
        protein: Math.round(m.macros.protein * ratio * 10) / 10,
        carbs: Math.round(m.macros.carbs * ratio * 10) / 10,
        fat: Math.round(m.macros.fat * ratio * 10) / 10,
      },
      source: 'ai-text',
    };
  });
}

/**
 * מנוע בניית 3 הצעות ארוחה מותאמות אישית המתחשב באופציות המאמן לסלוט, סוג יום וגמישות,
 * המטרה (חיטוב/מסה), שאלון ההתאמה, הערות המאמן וזיכרון הלמידה.
 */
export function buildSmartConstrainedSuggestions(
  target: MacroTargets,
  trainee: TraineeProfile,
  context?: SmartFallbackContext
): AiMealSuggestionOption[] {
  const { mode: goalMode } = resolveTraineeGoalMode(trainee);
  const ob = trainee.onboarding;
  const cleanJoined = (list?: string[], ignore: string[] = []) =>
    (list || [])
      .filter((x) => !ignore.includes(String(x || '').trim()))
      .join(' ');

  const allContextText = [
    cleanJoined(ob?.dietaryPreferences, ['אוכל הכל (ללא הגבלה)']),
    ob?.dietaryPreferencesNote || '',
    cleanJoined(ob?.dislikedOrAllergies, ['אין אלרגיות – אוכל הכל']),
    ob?.dislikedOrAllergiesNote || '',
    ob?.eatingChallenges?.join(' ') || '',
    ob?.scheduleAndNotes || '',
    trainee.coachAiNotes || '',
    ...(trainee.aiLearnedPreferences || []),
  ]
    .join(' | ')
    .toLowerCase();

  const favContextText = [
    ...(ob?.favoriteMustHaveFoods || []),
    ob?.favoriteMustHaveFoodsNote || '',
  ]
    .join(' | ')
    .toLowerCase();

  const vegan = allContextText.includes('טבעוני');
  const vegetarian = vegan || allContextText.includes('צמחוני');

  const noGluten =
    allContextText.includes('ללא גלוטן') ||
    allContextText.includes('גלוטן') ||
    allContextText.includes('צליאק');

  const onlyYellowCheese =
    !vegan &&
    (allContextText.includes('חוץ מגבינה צהובה') ||
      allContextText.includes('למעט גבינה צהובה') ||
      (allContextText.includes('לא אוכל גבינות') &&
        allContextText.includes('גבינה צהובה')));

  const noDairy =
    vegan ||
    allContextText.includes('ללא לקטוז') ||
    allContextText.includes('רגיש ללקטוז') ||
    allContextText.includes('אי סבילות ללקטוז') ||
    allContextText.includes('אלרגי לחלב') ||
    allContextText.includes('ללא מוצרי חלב') ||
    allContextText.includes('ללא חלב') ||
    allContextText.includes('לא אוכל חלב') ||
    allContextText.includes('לא אוכל גבינות');

  const noSoftDairy =
    noDairy ||
    onlyYellowCheese ||
    allContextText.includes('לא אוכל קוטג') ||
    allContextText.includes('לא אוכל יוגורט');

  const noFish =
    vegetarian ||
    allContextText.includes('לא אוכל דגים') ||
    allContextText.includes('לא אוכל טונה');

  const noChicken =
    vegetarian ||
    allContextText.includes('לא אוכל עוף') ||
    allContextText.includes('לא אוכל בשר');

  const noEggs =
    vegan ||
    allContextText.includes('לא אוכל ביצים') ||
    allContextText.includes('אלרגי לביצים');

  const noNuts =
    allContextText.includes('אגוזים') ||
    allContextText.includes('בוטנים') ||
    allContextText.includes('שקדים');

  const noSesame =
    allContextText.includes('לא אוכל טחינה') ||
    allContextText.includes('שומשום');

  const noRice = allContextText.includes('לא אוכל אורז');
  const noOats = allContextText.includes('לא אוכל שיבולת שועל');

  const flags: DietaryFlags = {
    vegan,
    vegetarian,
    noGluten,
    onlyYellowCheese,
    noDairy,
    noSoftDairy,
    noFish,
    noChicken,
    noEggs,
    noNuts,
    noSesame,
    noOats,
  };

  const likesSweet = /שוקולד|מתוק|קינוח|גליד|קרמבו|עוג/.test(favContextText);
  const likesPizzaOrFast = /פיצה|טוסט|בורקס|המבורגר|מאפ/.test(favContextText);

  const targetCal = Math.max(180, Math.min(1200, target.calories || 420));
  const scale = targetCal / 420;
  const tolPct = Math.min(
    30,
    Math.max(1, Math.round(Number(context?.tolerancePct ?? trainee.tolerancePercent) || 10))
  );

  const options: AiMealSuggestionOption[] = [];

  // 0. עדיפות ראשונה: אופציות מומלצות שהמאמן הגדיר לסלוט הנוכחי (ללא אלרגנים אסורים)
  const rawCoachOpts = Array.isArray(context?.slotRecommendedOptions)
    ? context!.slotRecommendedOptions
    : [];
  const safeCoachOpts = rawCoachOpts
    .map((o) => String(o || '').trim())
    .filter((o) => o.length > 0 && !optionConflictsWithDietaryFlags(o, flags))
    .slice(0, 3);

  const dayContextLabel = trainee.enableWorkoutRestSplit
    ? context?.resolvedDayType === 'rest'
      ? 'ליום מנוחה'
      : 'ליום אימון'
    : 'לתפריט היומי';

  for (let i = 0; i < safeCoachOpts.length; i++) {
    const optText = safeCoachOpts[i];
    const items = buildCoachRecommendedOptionItems(
      optText,
      targetCal,
      target,
      tolPct
    );
    options.push({
      id: `coach-opt-${i + 1}`,
      title: optText,
      whyItFits: `אופציה מומלצת מהמאמן ${dayContextLabel} — כמויות מותאמות ליעד ~${Math.round(
        targetCal
      )} קק״ל (±${tolPct}%).`,
      items,
      totals: sumMacros(items.map((it) => it.macros)),
    });
  }

  if (options.length >= 3) {
    return options.slice(0, 3);
  }

  const scaleItem = (
    name: string,
    baseGrams: number,
    unitPrefix: string,
    baseMacros: MacroTargets
  ): LoggedFoodItem => {
    const g = Math.max(10, Math.round(baseGrams * scale));
    const r = g / baseGrams;
    return {
      id: `sug-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      unitLabel: `${unitPrefix} (${g} גרם)`,
      quantity: 1,
      grams: g,
      macros: {
        calories: Math.round(baseMacros.calories * r),
        protein: Math.round(baseMacros.protein * r * 10) / 10,
        carbs: Math.round(baseMacros.carbs * r * 10) / 10,
        fat: Math.round(baseMacros.fat * r * 10) / 10,
      },
      source: 'ai-text',
    };
  };

  // אופציה 1: מותאמת למטרה, גלוטן, לקטוז/טבעונות ופינוקים
  const opt1Items: LoggedFoodItem[] = [];
  if (goalMode === 'cut' && likesSweet && !noDairy) {
    opt1Items.push(
      scaleItem('יוגורט דנונה PRO חלבון 20 גרם', 200, 'גביע אחד', {
        calories: 134,
        protein: 20,
        carbs: 11,
        fat: 1,
      }),
      scaleItem('בננה / תותים טריים', 100, 'מנת פרי', {
        calories: 70,
        protein: 0.9,
        carbs: 16.5,
        fat: 0.3,
      }),
      scaleItem('שוקולד מריר 70%', 12, '2 קוביות קטנות', {
        calories: 70,
        protein: 0.9,
        carbs: 5.5,
        fat: 5.0,
      })
    );
    options.push({
      id: 'opt-1',
      title: 'קערת יוגורט חלבון, פירות ושוקולד מריר',
      whyItFits: 'אופן הכנה: מוזגים את היוגורט לקערה, מוסיפים מעל פרי חתוך ושוברים את קוביות השוקולד.',
      items: opt1Items,
      totals: sumMacros(opt1Items.map((i) => i.macros)),
    });
  } else if (goalMode === 'cut' && likesPizzaOrFast && !noDairy && !onlyYellowCheese) {
    opt1Items.push(
      scaleItem(
        noGluten ? 'פיתה/לחמנייה ללא גלוטן' : 'לחם כוסמין מלא קל פרוס',
        64,
        '2 פרוסות',
        { calories: 135, protein: 6.5, carbs: 23, fat: 1.5 }
      ),
      scaleItem('גבינה צהובה עמק לייט 9% + רסק עגבניות', 60, '2 פרוסות + כף רסק', {
        calories: 118,
        protein: 16.2,
        carbs: 3.5,
        fat: 4.5,
      }),
      scaleItem("קוטג' 3%-5%", 125, 'חצי גביע', {
        calories: 108,
        protein: 14,
        carbs: 2,
        fat: 5,
      })
    );
    options.push({
      id: 'opt-1',
      title: 'טוסט-פיצה עם גבינה צהובה וקוטג׳ בצד',
      whyItFits: 'אופן הכנה: מורחים כף רסק עגבניות על פרוסות הלחם, מניחים מעל גבינה צהובה וקולים בטוסטר; מגישים עם הקוטג׳ בצד.',
      items: opt1Items,
      totals: sumMacros(opt1Items.map((i) => i.macros)),
    });
  } else {
    if (!noEggs) {
      opt1Items.push(
        scaleItem('ביצים (חביתה / מקושקשת)', 120, '2 יחידות', {
          calories: 172,
          protein: 15.1,
          carbs: 0.8,
          fat: 11.4,
        })
      );
    }
    if (onlyYellowCheese) {
      opt1Items.push(
        scaleItem('גבינה צהובה עמק לייט 9%', 50, '2 פרוסות', {
          calories: 103,
          protein: 15.5,
          carbs: 0.3,
          fat: 4.5,
        })
      );
    } else if (noDairy) {
      opt1Items.push(
        scaleItem('טופו צלוי / ממרח עדשים', 140, 'מנה', {
          calories: 175,
          protein: 19.6,
          carbs: 3.5,
          fat: 9.0,
        })
      );
    } else if (noSoftDairy) {
      opt1Items.push(
        scaleItem('גבינה צהובה עמק לייט 9%', 50, '2 פרוסות', {
          calories: 103,
          protein: 15.5,
          carbs: 0.3,
          fat: 4.5,
        })
      );
    } else {
      opt1Items.push(
        scaleItem(
          goalMode === 'cut' ? "קוטג' 3% תנובה" : "קוטג' 5% תנובה",
          125,
          'חצי גביע',
          goalMode === 'cut'
            ? { calories: 98, protein: 13.8, carbs: 2.0, fat: 3.8 }
            : { calories: 116, protein: 13.8, carbs: 1.9, fat: 6.3 }
        )
      );
    }

    if (noGluten) {
      opt1Items.push(
        scaleItem('פריכיות אורז מלא / תפוח אדמה אפוי', 130, 'מנה', {
          calories: 130,
          protein: 2.8,
          carbs: 28,
          fat: 0.4,
        })
      );
    } else {
      opt1Items.push(
        scaleItem(
          'לחם כוסמין מלא פרוס',
          goalMode === 'bulk' ? 96 : 64,
          goalMode === 'bulk' ? '3 פרוסות' : '2 פרוסות',
          goalMode === 'bulk'
            ? { calories: 225, protein: 10.0, carbs: 38.4, fat: 2.7 }
            : { calories: 150, protein: 6.7, carbs: 25.6, fat: 1.8 }
        )
      );
    }

    options.push({
      id: 'opt-1',
      title: noDairy
        ? 'חביתה עם מנת חלבון פרווה ולחם / תפוח אדמה'
        : onlyYellowCheese
        ? 'חביתת ביצים עם גבינה צהובה 9% ולחם כוסמין'
        : noGluten
        ? 'חביתת ביצים עם פריכיות או תפוח אדמה אפוי'
        : 'חביתת ביצים עם קוטג׳ ולחם כוסמין מלא',
      whyItFits: 'אופן הכנה: מכינים חביתה או מקושקשת במחבת נון-סטיק עם מעט ספריי שמן, ומגישים לצד התוספת והלחם/פריכיות.',
      items: opt1Items,
      totals: sumMacros(opt1Items.map((i) => i.macros)),
    });
  }

  if (options.length >= 3) {
    return options.slice(0, 3);
  }

  // אופציה 2: ארוחה חמה
  const opt2Items: LoggedFoodItem[] = [];
  if (!noChicken) {
    opt2Items.push(
      scaleItem(
        'חזה עוף צלוי על הפלנצ׳ה',
        goalMode === 'bulk' ? 160 : 140,
        'מנה',
        goalMode === 'bulk'
          ? { calories: 264, protein: 49.6, carbs: 0, fat: 5.8 }
          : { calories: 231, protein: 43.4, carbs: 0, fat: 5.0 }
      )
    );
  } else {
    opt2Items.push(
      scaleItem('נתחי טופו / קטניות מוקפצים', 160, 'מנה', {
        calories: 210,
        protein: 24,
        carbs: 8,
        fat: 9,
      })
    );
  }
  opt2Items.push(
    noRice
      ? scaleItem(
          'בטטה אפויה בתנור',
          goalMode === 'bulk' ? 220 : 150,
          goalMode === 'bulk' ? 'מנה גדולה' : 'יחידה בינונית',
          goalMode === 'bulk'
            ? { calories: 198, protein: 4.4, carbs: 45.5, fat: 0.4 }
            : { calories: 135, protein: 3.0, carbs: 31.0, fat: 0.3 }
        )
      : scaleItem(
          'אורז בסמטי מבושל',
          goalMode === 'bulk' ? 210 : 140,
          goalMode === 'bulk' ? 'כוס וחצי מבושלת' : 'כוס מבושלת',
          goalMode === 'bulk'
            ? { calories: 273, protein: 5.7, carbs: 58.8, fat: 0.7 }
            : { calories: 182, protein: 3.8, carbs: 39.2, fat: 0.4 }
        )
  );
  if (goalMode === 'bulk') {
    opt2Items.push(
      scaleItem('שמן זית / אבוקדו', 10, 'כף', {
        calories: 88,
        protein: 0,
        carbs: 0,
        fat: 10,
      })
    );
  } else {
    opt2Items.push(
      scaleItem('סלט ירקות טרי קצוץ', 180, 'קערה גדולה', {
        calories: 38,
        protein: 1.8,
        carbs: 7.2,
        fat: 0.3,
      })
    );
  }

  options.push({
    id: 'opt-2',
    title: !noChicken
      ? `חזה עוף על הפלנצ׳ה עם ${noRice ? 'בטטה אפויה' : 'אורז בסמטי'}${
          goalMode !== 'bulk' ? ' וסלט ירקות' : ''
        }`
      : `נתחי טופו מוקפצים עם ${noRice ? 'בטטה אפויה' : 'אורז בסמטי'}`,
    whyItFits:
      goalMode === 'bulk'
        ? 'אופן הכנה: צולים את מנת החלבון במחבת פסים/פלנצ׳ה כ-4 דקות מכל צד עם תבלינים, ומגישים לצד התוספת החמה ושמן זית/אבוקדו.'
        : 'אופן הכנה: צולים את מנת החלבון על פלנצ׳ה חמה כ-4 דקות מכל צד עם פפריקה ופלפל, ומגישים עם הפחמימה והירקות חתוכים בצד.',
    items: opt2Items,
    totals: sumMacros(opt2Items.map((i) => i.macros)),
  });

  if (options.length >= 3) {
    return options.slice(0, 3);
  }

  // אופציה 3: ארוחה מהירה
  const opt3Items: LoggedFoodItem[] = [];
  if (!noFish) {
    opt3Items.push(
      scaleItem('טונה בהירה במים (מסוננת)', 112, 'קופסה אחת', {
        calories: 125,
        protein: 29.1,
        carbs: 0,
        fat: 0.9,
      }),
      scaleItem('בטטה אפויה בתנור', 160, 'יחידה בינונית', {
        calories: 144,
        protein: 3.2,
        carbs: 33.1,
        fat: 0.3,
      }),
      noSesame
        ? scaleItem('אבוקדו טרי', 65, 'חצי אבוקדו', {
            calories: 104,
            protein: 1.3,
            carbs: 5.5,
            fat: 9.5,
          })
        : scaleItem('טחינה גולמית 100% שומשום', 15, 'כף אחת', {
            calories: 97,
            protein: 3.3,
            carbs: 1.7,
            fat: 8.7,
          })
    );
  } else {
    opt3Items.push(
      scaleItem(
        noDairy ? 'אבקת חלבון צמחית (אפונה / סויה)' : 'אבקת חלבון (Whey / צמחי)',
        32,
        'סקופ אחד',
        { calories: 123, protein: 25, carbs: 2.5, fat: 1.4 }
      ),
      !noOats && goalMode === 'bulk'
        ? scaleItem('שיבולת שועל מלאה', 50, 'חצי כוס', {
            calories: 185,
            protein: 6.5,
            carbs: 31,
            fat: 3.4,
          })
        : scaleItem('בננה בינונית', 115, 'יחידה', {
            calories: 102,
            protein: 1.3,
            carbs: 26.2,
            fat: 0.3,
          }),
      noNuts
        ? scaleItem('שוקולד מריר 70%', 14, '2 קוביות', {
            calories: 82,
            protein: 1.1,
            carbs: 6.2,
            fat: 5.7,
          })
        : scaleItem(
            goalMode === 'bulk' ? 'חמאת בוטנים טבעית / שקדים' : 'שקדים טבעיים',
            goalMode === 'bulk' ? 25 : 15,
            goalMode === 'bulk' ? 'כף גדושה' : 'כ-12 יחידות',
            goalMode === 'bulk'
              ? { calories: 150, protein: 6.0, carbs: 4.5, fat: 12.5 }
              : { calories: 87, protein: 3.1, carbs: 3.2, fat: 7.5 }
          )
    );
  }

  options.push({
    id: 'opt-3',
    title: !noFish
      ? `טונה במים עם בטטה אפויה ו${noSesame ? 'אבוקדו' : 'טחינה'}`
      : `שייק חלבון עם ${
          !noOats && goalMode === 'bulk' ? 'שיבולת שועל' : 'בננה'
        } ו${noNuts ? 'שוקולד מריר' : goalMode === 'bulk' ? 'חמאת בוטנים' : 'שקדים'}`,
    whyItFits: !noFish
      ? `אופן הכנה: אופים את הבטטה בתנור/מיקרוגל עד ריכוך, מסננים את הטונה מהמים ומגישים יחד עם ${
          noSesame ? 'פרוסות אבוקדו' : 'כף טחינה מדוללת במעט מים ולימון'
        }.`
      : 'אופן הכנה: טוחנים את אבקת החלבון עם מים קרים או קרח בבלנדר יחד עם הפרי והתוספת עד לקבלת מרקם אחיד.',
    items: opt3Items,
    totals: sumMacros(opt3Items.map((i) => i.macros)),
  });

  return options.slice(0, 3);
}
