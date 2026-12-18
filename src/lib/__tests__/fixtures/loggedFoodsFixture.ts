/** A diary with every trap the logged-foods flattening must avoid (shared by the TS and the SQL tests). */
export const item = (name: string, grams: number, kcal100: number, extra: Record<string, unknown> = {}) => ({
  id: `i-${name}-${grams}`,
  name,
  grams,
  unitLabel: `${grams} גרם`,
  quantity: 1,
  per100g: { calories: kcal100, protein: 10, carbs: 10, fat: 5 },
  macros: { calories: (kcal100 * grams) / 100, protein: grams / 10, carbs: grams / 10, fat: grams / 20 },
  source: 'catalog',
  ...extra,
});

export const loggedFoodsFixtureLogs = {
  __profile_meta: { savedMeals: [{ id: 'p1', title: 'ארוחה שמורה', items: [item('לא ביומן', 100, 100)] }] },
  'not-a-date': { meals: { s: { items: [item('גם לא', 100, 100)] } } },
  '2026-01-05': {
    meals: {
      breakfast: {
        items: [item('ביצה קשה', 60, 155), item('לחם מלא', 30, 250)],
        history: [{ snapshot: { items: [item('פריט שנמחק', 100, 100)] } }],
        aiSuggestedExtras: [item('הצעה שלא התקבלה', 10, 800)],
        pendingCoachDeletedItems: [{ item: item('המאמן מחק', 50, 100) }],
        chat: [{ id: 'm1', text: 'x', quotedTargets: [{ itemId: 'q', name: 'מצוטט' }] }],
      },
    },
  },
  '2026-03-10': {
    meals: {
      lunch: {
        items: [
          item('שקשוקה', 350, 120, {
            source: 'ai-photo',
            components: [
              item('ביצה', 120, 150, { componentRole: 'ingredient' }),
              item('רוטב עגבניות', 200, 60, { componentRole: 'sauce' }),
              item('שמן זית', 10, 884, { componentRole: 'cooking-oil' }),
            ],
          }),
          item('ביצה  קשה ', 120, 155),
        ],
      },
    },
  },
  '2026-03-11': {
    meals: {
      dinner: {
        items: [
          // macros only (older items have no per100g): 300 kcal in 200 g -> 150 per 100 g
          { id: 'x', name: 'אורז לבן', grams: 200, macros: { calories: 300, protein: 6, carbs: 64, fat: 1 }, source: 'ai-text' },
          // junk that must be skipped
          { id: 'z1', name: '', grams: 100, per100g: { calories: 100, protein: 1, carbs: 1, fat: 1 } },
          { id: 'z2', name: '123', grams: 100, per100g: { calories: 100, protein: 1, carbs: 1, fat: 1 } },
          item('אפס גרם', 0, 100),
          item('קלוריות בלתי אפשריות', 100, 5000),
          { id: 'z3', name: 'מאקרו שבור', grams: 100, per100g: { calories: 'abc', protein: 1, carbs: 1, fat: 1 } },
          item('חלבון כבד מהפריט', 100, 400, { per100g: { calories: 400, protein: 90, carbs: 40, fat: 10 } }),
          { id: 'z4', name: 'מספרים כטקסט', grams: '50', per100g: { calories: '200', protein: '10', carbs: '20', fat: '5' } },
        ],
      },
    },
  },
};

