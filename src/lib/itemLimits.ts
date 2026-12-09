/**
 * ONE place for the size limits of a logged food item. The same numbers apply on every surface:
 * the meal drawer (checked before saving), `/api/data` (clamp, see loggedItemClamp.ts), the MCP tools, the AI routes
 * and the serving-unit editors. An architecture guard fails the build if one of these literals is copied elsewhere.
 *
 * Why these numbers: nobody eats more than 5 kg of one thing in one entry, and 10,000 kcal is above anything a
 * single entry can honestly hold (5 kg of bread is about 13,000, but that is not a meal; the limit is a sanity
 * bound against typos like an extra zero, not a nutrition rule).
 */
export const MAX_ITEM_GRAMS = 5000;
export const MAX_ITEM_KCAL = 10000;
/** protein / carbs / fat of one item, in grams: a macro cannot outweigh the item itself. */
export const MAX_ITEM_MACRO_GRAMS = MAX_ITEM_GRAMS;
/** number of servings ("units") of one item. */
export const MAX_ITEM_QUANTITY = 1000;
/** the weight one serving unit ("slice", "bowl") may be defined with. */
export const MAX_UNIT_GRAMS = MAX_ITEM_GRAMS;
export const MAX_ITEM_NAME_CHARS = 200;
/** components of one AI-analysed item (one level): the analyze-meal route and MCP proposals cut at the same number. */
export const MAX_AI_COMPONENTS = 20;

/**
 * Recipes (saved dishes) describe a whole pot, not a portion, so they are bigger by design.
 * A component of a dish, and the total yield of a dish.
 */
export const MAX_RECIPE_COMPONENT_GRAMS = 10000;
export const MAX_RECIPE_YIELD_GRAMS = 20000;
