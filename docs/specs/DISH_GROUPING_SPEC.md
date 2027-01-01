# Dishes: grouping, ungrouping, home-pot recipes, saved meals (app + MCP)

Status: all of A, B1, B2 and C1–C5 implemented on branch `claude/funny-faraday-knjgtl` (2026-12-20, see GAPS H59); B3 and D are not doing by design; `move_food_item` (C3) deferred. Unit, route and MCP integration tests only, not checked in a real browser. Written 2026-12-20 from a code read of the current branch (file:line references are
from that read; re-check them before editing). Owner decisions are marked **DECISION**.

Question that started it: "Can I pick items (challah, ketchup, cheese) and combine them into one dish (toast), in the
app and over MCP?" Answer today: yes in the app (meal drawer → "בחר" → "אחד למנה"), no over MCP. While checking
that, several related bugs and gaps turned up; this spec covers all of them.

## Data model (unchanged by this spec)

- A meal holds `LoggedFoodItem[]`. A dish is an item with `components` (src/types/nutrition.ts:358). The parent's
  grams and macros are always the sum of its components (`recalculateParentDish`, src/lib/compositeDishes.ts:67).
- Max depth is 3: meal → dish → components. `stripNestedComponents` enforces it; grouping a dish into a new dish
  flattens it (`groupItemsAsCompositeDish`, compositeDishes.ts:290). Section D explains why this stays.
- `groupItemsAsCompositeDish` keeps the original item ids on the components. Several fixes below rely on that: a
  top-level id that "disappears" but shows up as a component id was moved into a dish, not deleted.
- Saved meals (`SavedMealPreset`, nutrition.ts:971): `presetKind` `'dish' | 'meal'`, optional `recipeYieldGrams`
  (a "home pot": the components are the RAW ingredients of the whole pot, `recipeYieldGrams` is the cooked weight of
  the whole pot). A plate from the pot is built by `computeYieldPortionDish` (compositeDishes.ts:237).

## Ground rules

Same as docs/MCP_UI_PARITY_SPEC.md "Ground rules for every item", in short:

- MCP writes stay inside one `agentWrite` → `updateTraineeAtomic` (one windowed read, one CAS write). No extra
  trainee loads; responses carry ids and short summaries only (Vercel FOT is close to its limit).
- One source of truth: the app and MCP call the same helper for the same action. Where a helper lives only in a
  component or in `src/app/api/data/route.ts` (route files cannot export helpers), move it to `src/lib/` first.
- New MCP tools: narrowest existing scope, every input through `safeText` / numeric ranges and into the idempotency
  fingerprint, `COACH_EDIT_UNSEEN` guard like `update_food_item`, `old_date_confirm_token` like every dated write.
  Tool description ≤ 2000 chars and server instructions < 2 KB (both test-enforced, GAPS H43).
- New stored fields must pass the `/api/data` sanitizers or the next app save strips them.
- Each item gets tests in `src/lib/__tests__/` that assert what the UI would show, not only the tool result.
  `npm test` green before each commit (CLAUDE.md iron rule 4 covers `/api/data`).

---

## A. Bugs (data correctness first)

### A1. A home-pot saved meal is logged as the WHOLE pot (HIGH, silent over-count) — DONE

Implemented as below with these choices: the plate-weight prompt has no pre-filled number (owner decision 1:
"always ask"; the drawer has no diary history to pre-fill the last plate weight from); in the library "הוסף הכל"
becomes "הוסף מנת צלחת" for a pot and "הוסף נבחרים" is hidden (picking raw ingredients of a pot has no meaning);
"sync back to saved meal" is refused for a pot plate (it overwrote the recipe with one plate). The `pickedIds` option
was not needed.

**Now.** Only one path asks for the plate weight: the pot widget in the saved-meals library
(`handleUsePotYieldPortion`, src/components/SavedMealsLibraryTab.tsx:519). Every other path logs the preset's items
as they are, i.e. the raw weight and macros of the whole pot:

| Path | Where |
|---|---|
| Library "use" button | `handleUsePresetExact` → `cloneItemsForLog`, SavedMealsLibraryTab.tsx:479 / :386 |
| Drawer hub, top-3 saved meals | `addPreset`, src/components/AddMealDrawer.tsx:~6274 |
| Drawer search results, saved meal row | inline onClick, AddMealDrawer.tsx:~6729 |
| MCP `log_saved_meal` | `logSavedMealForAgent`, src/lib/mcpDiary.ts:~887 (`servings` scales the whole pot, 0.25–5) |

Example: a 2,000 g pot of meatballs (≈3,000 kcal raw ingredients) logged via the drawer or an agent adds ≈3,000 kcal
to the meal. The row shows a "סיר 2000g" badge, nothing else warns. MCP `search_food` does not even tell the agent
the preset is a pot (`projectSavedMeal`, mcpDiary.ts:325, has no yield field).

**Fix.**
- New `src/lib/savedMealLog.ts`: `buildItemsFromSavedMeal(preset, opts: { servings?: number; servingGrams?: number;
  pickedIds?: Set<string> })` → `{ items } | { error: 'POT_NEEDS_SERVING_GRAMS' | ... }`. It owns the rule now
  copied four times (dish preset with >1 item → one composite dish; fresh ids; `sourcePresetId`; pot → 
  `computeYieldPortionDish`). All four paths call it.
- Pot preset (`recipeYieldGrams > 0`): `servingGrams` required, `servings` refused.
- App: the three quick-add paths open a small "כמה שמת בצלחת?" sheet (reuse the library pot widget's input and
  preview) instead of adding directly. **DECISION:** always ask (recommended), or pre-fill 200 g as the library does
  today (`potServingDrafts ?? '200'`, SavedMealsLibraryTab.tsx:2219). Recommendation: pre-fill the trainee's last
  plate weight for that preset if we have one, else empty; never add without a confirm tap.
- MCP `log_saved_meal`: new optional `serving_grams` (1 … `MAX_ITEM_GRAMS`). Pot without it →
  `POT_NEEDS_SERVING_GRAMS: "<title>" is a home pot (cooked yield N g): ask the user how many grams were on the
  plate and pass serving_grams`. `servings` with a pot → `INVALID_INPUT`. Both go into the fingerprint.
- MCP `search_food` saved meals: add `recipe_yield_grams` when set, so the agent knows to ask before calling.
- History summary for a pot plate: `נוספה מנת צלחת (200g) מתוך הסיר "<title>"` (same text as the library banner).

**Tests.** Unit: `buildItemsFromSavedMeal` for dish / meal / pot / picked subset. MCP: pot without
`serving_grams` → error and nothing written; with it → one dish whose grams = serving_grams and macros =
pot macros × serving/yield. Replay with the same key adds nothing.

### A2. Pot yield silently capped at 10 kg in the math (LOW, rare) — DONE

**Now.** `clampGrams` caps at `MAX_RECIPE_COMPONENT_GRAMS` (10,000; src/lib/itemLimits.ts:26). It is used for the
pot's cooked yield in `computeYieldPortionDish` (compositeDishes.ts:245) and when creating a pot dish
(SavedMealsLibraryTab.tsx:638/648), while the server allows `MAX_RECIPE_YIELD_GRAMS` (20,000). A 15 kg pot is
computed as 10 kg → every plate is 1.5× too high.

**Fix.** `clampYieldGrams()` with `MAX_RECIPE_YIELD_GRAMS`, used in those three places. Unit test with 15,000 g.

### A3. A coach who groups items creates fake "deleted" notices; restoring one double-counts (MEDIUM) — DONE

Implemented as below, except: `changeKind` stays `'removed'` for a moved item (the conflict-detail types and
the push notifier keep their unions); the move is told by `movedIntoItemId`. A move is only recorded when the id is
a NEW component (not one that was inside a dish already), so an old stray id collision stays a delete. The
"moved out" direction is left for B1, which is the first feature that produces it. Restore refuses only an item that
is inside a dish; a top-level id clash keeps its old behaviour (fresh id).

**Now.** History diffs only top-level ids (`computeMealItemChanges`, src/lib/mealHistory.ts:191). Grouping 3 items
= 3 "removed" + 1 "added". For a coach edit, `applyCoachDiffToMeal` (mealHistory.ts:491) turns every "removed" into a
`pendingCoachDeletedItems` card, so the trainee sees "המאמן מחק: חלה / קטשופ / גבינה" with restore buttons. The
restore handler (src/app/api/data/route.ts:~2750) only checks top-level ids for duplicates, so restoring "חלה" adds
it again while it is still inside "טוסט": its calories count twice. The trainee's own history shows the same
3-removed/1-added noise (no restore card, but a confusing entry).

**Fix.**
- `MealHistoryItemChange` gets optional `movedIntoItemId` / `movedIntoName`. In `computeMealItemChanges`, a removed
  top-level id that appears as a component id of a next item is recorded as moved (summary `הועבר למנה "<name>"`),
  without `removedItem`. The reverse (B1 ungroup): a new top-level id that was a component before is "moved out".
- `applyCoachDiffToMeal`: no deleted-item notice for moved items.
- Restore handler: refuse (409, `ITEM_ALREADY_IN_MEAL`) when the item's id exists anywhere in the meal, components
  included. Same guard for any MCP restore path that re-adds a single item.
- Add the two fields to the history-entry sanitizer in `/api/data` (check where `itemChanges` is sanitized).
- History UI: one line "אוחדו למנה: טוסט (חלה, קטשופ, גבינה)" instead of four.

**Tests.** Coach groups 3 items → 0 notices, 1 history entry with 3 moved changes. Restore of a moved id → 409, meal
unchanged. Old history entries without the new fields still render.

### A4. Grouping a dish flattens it without saying so (LOW, UX) — DONE

**Now.** Selecting "טוסט" (a dish) and "סלט" (a dish) and pressing "אחד למנה" makes one dish of 6 components; the
names "טוסט" and "סלט" are gone. No warning (AddMealDrawer.tsx:3879, modal at ~11183).

**Fix.** When any selected item is a dish, the group modal shows: `"טוסט", "סלט" יפורקו למרכיבים שלהם בתוך המנה
החדשה.` The MCP tool (C1) returns `flattened: ["טוסט","סלט"]` and its description tells the agent to say so.

**Done.** As written; one dish gets the singular wording (`המנה "X" תפורק...`).

---

## B. App features

### B1. Ungroup a dish ("בטל קבוצה", formerly "פרק מנה") — DONE

**Now.** The dish row can rename, edit/remove/add a component, remove the whole dish (CompositeDishRow.tsx ~1105–1536).
A dish cannot be split back into items; the only way is delete + re-add.

**Fix.**
- `ungroupCompositeDish(items, dishId)` in compositeDishes.ts: replaces the dish by its components at the same
  position; components keep their ids (A3 records "moved out"). A dish-level `itemTime` is copied to components that
  have none. `sourcePresetId` and `recipeYieldGrams` are dropped (they describe the dish).
- Pot-plate components carry `unitLabel` "N גרם (גלם יחסי)" (compositeDishes.ts:265). After ungrouping they are
  standalone items whose grams are RAW-relative, which is confusing. **DECISION:** block ungroup on pot plates
  (recommended: show "מנה מסיר ביתי לא ניתנת לפירוק"), or allow with the label kept.
- Button "פרק מנה" in the dish row actions, next to "הסר מנה שלמה". Undo through the existing meal history.

**Done.** `ungroupDishInMeal` (compositeDishes.ts). Pot plates are blocked (the recommended option): the button is not
shown on a pot plate, and the helper refuses `POT_PLATE`.
**Changed 2026-12-26 (owner decision).** The old name read as "show what the dish is made of", and the button sat next to
"הסר מנה שלמה". It is now "בטל קבוצה" in the dish menu (long press / ⋮), and its toast has a "בטל" button
(`regroupReleasedDish`). History records the split as `ungrouped` (no restore card).

### B2. Move a component out of a dish, or an item into an existing dish — DONE

**Now.** Neither exists. Workaround: remove + re-add (loses AI fields, history shows delete/add).

**Fix.**
- "הוצא מהמנה" on a component: `extractComponent(items, dishId, componentId)`; the component becomes a top-level
  item right after the dish; the dish is re-summed; a dish left with one component stays a dish (consistent with the
  remove path, which only drops a dish at zero components).
- "הוסף למנה…" in selection mode when exactly one selected item is a dish and the others are plain items:
  `addItemsToDish(items, dishId, itemIds)`. Selected dishes other than the target are refused (no flatten surprise).
- **DECISION:** both, or only "הוצא מהמנה" now (recommended: both are small once B1's helper exists).

**Done (both).** `extractComponentFromDish` and `addItemsToDish` (compositeDishes.ts). "הוצא מהמנה" shows only when
the dish has more than one component. The selection bar shows 'הוסף ל"<dish>"' when exactly one selected item is a
dish; adding into a pot plate or adding a dish is refused. History: an extracted item is "moved out" (`movedOutOfItemId`).
**Changed 2026-12-27 (owner decision).** "הוצא מהמנה" is also in the component menu (long press / ⋮), has "בטל", and works
on a home-pot plate: the ingredient leaves with its raw weight (marked "גולמי") and the plate loses that share's cooked
weight (`withPotFactor` works out the ratio for plates saved before it was stored). Paste into a pot plate or of a dish
into a dish is allowed (ARCHITECTURE §15); `addItemsToDish` itself (selection bar, MCP) still refuses both.

### B3. Group components that belong to different dishes — NOT doing

Selection mode can select components, but "אחד למנה" only takes top-level items (`selectedTop`,
AddMealDrawer.tsx:3882). Pulling components out of two dishes into a third is rare and makes undo hard. B2 covers the
real need (extract, then group). Documented so nobody "fixes" it by accident.

---

## C. MCP

Today an agent can add single items, edit an item or a component (`update_food_item` + `component_path`), remove a
top-level item, and log an existing saved meal. It cannot group, ungroup, remove a component, add into a dish, or
create a saved meal. All new tools: scope `diary:write` unless stated, `COACH_EDIT_UNSEEN` guard on every item they
touch, history entry kind `manual_edit` with deviceId `AGENT_DEVICE_ID`, response `{ item (projected), slot_totals,
day_consumed, replayed }`.

### C1. `group_food_items` — DONE

- Input: `meal_slot_id`, `date?`, `item_ids` (2–20 distinct top-level ids), `title` (2–60 chars), `idempotency_key`,
  `old_date_confirm_token?`, `coach_edit_decision_token?`.
- Behaviour: exactly the app's `handleConfirmGroupSelected` (AddMealDrawer.tsx:3879): dish inserted at the first
  selected item's position, `groupItemsAsCompositeDish`. Move that logic into compositeDishes.ts
  (`groupSelectedInMeal(items, ids, title)`) and call it from both.
- Errors: `NOT_FOUND` (an id is not a top-level item; message says component ids cannot be grouped),
  `INVALID_INPUT` (duplicates, <2 ids), `MEAL_FULL` not possible (grouping shrinks the list).
- Fingerprint: `[date, slot, sorted ids, title]`.
- Response adds `flattened: string[]` (A4).
- Description: use it when the user says several logged items are one dish ("the bread, ketchup and cheese were a
  toast"), or right after adding the parts of one dish; confirm the title with the user; dishes among the ids are
  flattened, say so.

### C2. `ungroup_food_item` — DONE

`meal_slot_id`, `date?`, `item_id` (a dish), keys as above. Calls B1's helper. Same pot-plate rule as B1's DECISION.

### C3. Component parity for existing tools — DONE (`move_food_item` shipped as C6)

- `remove_food_item`: optional `component_path` (as in `update_food_item`) to remove one component; the parent is
  re-summed; removing the last component removes the dish. Same history semantics as the app's "הסר מרכיב מהמנה".
  The answer returns the updated `dish`; `get_day` lists the parts and their ids in `components` (2026-12-26: before
  that only `export_meals` did, so agents could not find the id).
- `add_food_item`: optional `into_dish_item_id` to add the new item as a component of an existing dish (app: "הוסף
  מרכיב למנה"). Refused when the target is not a dish.
- Optional, after B2: `move_food_item` (`item_id`, `component_path?`, `to_dish_item_id | to_top_level: true`).
  **DECISION:** ship with C1–C3 or wait for usage (recommended: wait; C1 + C2 + C3 cover the common cases).

### C4. Saved meals from MCP: `upsert_saved_meal`, `delete_saved_meal` — DONE

`upsert_custom_food`'s description says outright that a dish the user eats often "is a saved meal (created in the
app)". This closes that.

- Prerequisite: move `buildSanitizedSavedPreset` (src/app/api/data/route.ts:872) and what it needs into
  `src/lib/savedMealSanitize.ts`; the route imports it. No behaviour change, own commit.
- `upsert_saved_meal` input:
  - create from logged items: `from: { date?, meal_slot_id, item_ids? }` (all items of the meal when omitted) —
    the common case ("save what I just ate as 'toast'");
  - `title`, `kind: 'dish' | 'meal'`, `recipe_yield_grams?` (only with `kind: 'dish'`), `pinned?`, `favorite?`;
  - edit by `id`: omitted fields keep their value (the `upsert_custom_food` rule, GAPS H44 item 2).
  - No free-form item lists in this round: items come from the diary, so values are the ones the app already
    validated. Photos: copy the meal's stored-media photo URL only (never inline `data:`), like `log_saved_meal`.
- `delete_saved_meal`: `id`. Logged meals keep their values (as `delete_custom_food`).
- **DECISION:** scope. `diary:write` (recommended: creation reads diary items and the result feeds `log_saved_meal`,
  which is already `diary:write`) or `prefs:write` (where favorites live).
- **DECISION:** a cap on saved meals per trainee. None found in the code read; agents can create in a loop. Recommend
  200, enforced in the shared sanitizer so the app gets it too.

**Done, with these differences:**
- The builder moved to `src/lib/savedMealPreset.ts` (not `savedMealSanitize.ts`), with the item sanitizer passed in:
  the route passes its client-input sanitizer, MCP passes `clampLoggedItems` (items come from the stored diary).
- There WAS a cap, found while doing this: the app's upsert did `[new, ...list].slice(0, 120)`, so the 121st saved
  meal silently deleted the oldest one. The cap stays 120 (`MAX_SAVED_MEALS`), but a new saved meal past it is now
  refused: the app gets 409 `SAVED_MEALS_FULL` with a Hebrew message, MCP gets `SAVED_MEALS_FULL`. Editing still works
  at the cap. Existing lists are not cut.
- Field names: `saved_meal_id` (as in `search_food`/`log_saved_meal`), `from_meal` (not `from`).
- `kind: 'dish'` with several items saves ONE dish holding them, like the app's "save as one dish".
- `recipe_yield_grams: 0` clears the pot flag (the app's builder cannot clear it; see GAPS H59).
- A new saved meal's id is derived from the idempotency key, so a retry returns the same saved meal.
- Scope `diary:write` (the recommended option); reading the source meal also needs `diary:read`.
- Meal-only marks (coach badges, `itemTime`) are dropped from copied items.

### C6. `copy_food_items`, `move_food_items` — DONE

The app's copy / cut / paste / duplicate / "הוצא מהמנה" for agents (`src/lib/mcpClipboard.ts`, rules shared with the app
in `src/lib/mealClipboard.ts`). An agent has no clipboard: one call names `from_meal` and `to_meal`.

- Without `to_meal`: copy = duplicate under the source, move = take parts out of their dish.
- `to_meal.into_dish_ids`: paste inside dishes; a pasted dish becomes one part.
- A move is one atomic trainee write, not the app's two saves: both meals are in the same row.
- A move writes the source day too, so that day's lock, old-date confirmation and coach-edit gate apply. When both
  dates are older than 14 days, one confirmation names both and its token covers exactly that pair.
- Reading the source needs `diary:read` as well.
- Photos and the description go along by the app's rule (ARCHITECTURE §15): `images_copied` / `images_moved`, `images_left_in_source`, `note_copied` / `note_moved`, `note_left_in_source`.
- No copying between trainees: a token belongs to one trainee and there is no coach connection.

### C5. Discoverability

- `search_food.saved_meals[]`: add `recipe_yield_grams` (A1) and `kind` is already there.
- `get_day` items already list components with ids (mcpDiary2.ts:607); nothing to add.
- Server instructions: one routing line ("several logged items that are one dish → group_food_items") only if it
  fits under 2 KB; otherwise the tool descriptions carry it.

**Done.** `search_food` shows `recipe_yield_grams` and `per_100g_cooked`. The routing lives in the tool descriptions
and in the agent connection prompt (src/lib/agentPrompt.ts), not in the server instructions. `upsert_custom_food`'s
description now points to `upsert_saved_meal`.

---

## D. Decided not to do (with reasons)

### D1. A 4th level (dish inside a dish)

The real cases are home spreads/sauces inside a sandwich and a pot plate inside a bowl. Cost (code read):
`components` is already recursive in the type and the DB is JSON, but `CompositeDishRow.tsx` (1,782 lines) renders
one level, 11 `stripNestedComponents` call sites in the drawer/library/row flatten on purpose, server clamping
(`loggedItemClamp.ts:67`), export (`mealExport.ts:336`) and the MCP AI format (`mcpAi.ts:190`) stop at depth 2,
`mergeScopedAdjustmentResult` assumes selected ids are top-level or direct children, and old cached clients would
flatten a nested dish on their next edit and save it through CAS without an error (silent data loss; needs a version
gate). Estimate 1.5–3 weeks for one developer. The value is low: a home spread is better as a personal food (D2).
Revisit only if users ask for it repeatedly.

### D2. Home recipe used as an ingredient

Adding a pot plate into another dish works today: it is flattened, macros stay right, only the label "<pot name>"
is lost. If that turns out to matter, the cheap option is "שמור כמזון אישי" on a pot preset: a personal food with
`per100g = pot macros / recipeYieldGrams × 100`, linked by `sourcePresetId` and regenerated when the preset is
edited. Not in this round. **DECISION** later, after A1 ships and real use shows the need.

### D3. Deterministic grouping inside AI analysis

`analyze_meal` / the app's analysis already return dishes with components when the model sees one. Forcing a
structure from text ("טוסט עם...") is a prompt change with its own evaluation cost; out of scope here. C1 lets the
agent fix the structure after the fact.

---

## E. Order and rough size

| Step | Items | Size |
|---|---|---|
| 1 | A2 (yield cap) | hours |
| 2 | A1 (pot logging, all 4 paths + MCP param + search field) | 1–2 days |
| 3 | A3 (moved-into history, notices, restore guard) | 1 day |
| 4 | Extract `groupSelectedInMeal`; C1 `group_food_items`; A4 warning (app + MCP) | 1 day |
| 5 | B1 ungroup + C2 | 1 day |
| 6 | C3 (`remove_food_item` component_path, `add_food_item` into_dish) | 0.5–1 day |
| 7 | Extract saved-meal sanitizer; C4 | 1–2 days |
| 8 | B2 (extract / add-to-dish in the app) | 1 day |

Each step is its own commit with its tests; steps 2–3 touch `/api/data` history/restore paths, so `npm test`
(guards included) before each.

## F. Owner decisions (summary)

1. A1: pot quick-add always asks for the plate weight (recommended) vs pre-filled 200 g.
2. B1/C2: ungroup of a pot plate blocked (recommended) vs allowed.
3. B2: both "הוצא מהמנה" and "הוסף למנה" now (recommended) vs only the first.
4. C3: `move_food_item` now vs later (recommended: later).
5. C4: scope `diary:write` (recommended) vs `prefs:write`; saved-meal cap 200 (recommended).

Applied 2026-12-20 without a separate answer, per the recommendations: 1 always ask (no pre-fill: the drawer has no
diary history to take the last plate from); 2 blocked; 3 both; 4 later; 5 `diary:write`, cap kept at the existing
120 but refusing instead of dropping.
6. D2: personal food from a pot recipe, later, only if needed.
