# MCP ↔ UI parity: implementation spec (top 10 gaps)

Status: spec, not implemented. Source: the MCP-vs-UI audit of 2026-12-09 (code-verified unless marked).
Owner decisions needed are marked **DECISION**.

## Ground rules for every item

- **Vercel FOT (10 GB/month, close to the limit).** Every MCP write already does one windowed trainee read and
  one atomic update (`agentWrite` → `updateTraineeAtomic`). Every fix below must stay inside that same read and
  write: no extra `getSingleTraineeFromServer`, no full trainee loads, no image bytes through Vercel, and responses
  carry ids and short summaries only. Where a fix needs a second store (food history), it is one small SQL write,
  fire-and-forget, after the commit.
- **One source of truth with the UI.** Reuse the UI's own helpers (`applyWeighIn`, `clearCoachEditBadgesOnMeal`,
  `buildSanitizedCustomFood`, the analyze-meal route through `callAppRoute`). Do not write a second copy of a rule.
- **Security and privacy.** Scopes stay as they are (a new tool gets the narrowest existing scope). Every new
  input is sanitized (`safeText`, numeric ranges) and goes into the idempotency fingerprint. Text from user data
  stays data. No raw prompts, image data or other trainees' data in history entries, audit metadata or responses.
- **New stored fields** must be added to the `/api/data` sanitizers (data/route.ts), or the next app save strips
  them. Check this for every item that adds a field.
- **Tests.** Each item gets an MCP integration test in `src/lib/__tests__/` (in-process harness, see
  mcpDiary.test.ts) that asserts what the UI would show, not only what the tool returns.

## Who does what

- **Correction session** (`AI meal correction: MCP tool + optional photos`, already working in `src/lib/mcpAi.ts`):
  items 4, 5, 6. They touch the same functions as its task; doing them elsewhere would conflict.
- **This branch:** items 1, 2, 3, 7, 8, 9, 10.

---

## 1. `log_body` weight corrupts the weigh-in history (HIGH, data loss)

**Now:** mcpDiary2.ts:542-544 sorts the whole history with `localeCompare` (the Hebrew `"התחלה"` start entry
sorts after the ISO dates), trims to 60 entries, and moves `currentWeight` only if the last entry is this date.
The app uses `applyWeighIn` (weightHistory.ts:34), which keeps undated entries in place and has no cap (server
cap 400, data/route.ts:3556). Visible effect: the current weight stops updating after the first agent weigh-in,
"ק״ג מההתחלה" is computed from the wrong entry, entries past 60 are lost.

**Fix:**
- Replace the block with `applyWeighIn(t.weightHistory || [], t.currentWeight, date, w)` (as `log_metrics`
  already does) and keep writing the day's `weightKg`.
- Check-in weight (same function, line 561): fall back to the weight recorded for that date in the history
  (`getWeightForDate`), then `currentWeight`; never `logs[date].weightKg` (a stale snapshot from `emptyDay`).
- Measurements: set `weightKg` on the entry like the UI does (TraineeMobileView.tsx:3718-3722).

**Repair of existing data (DECISION: run it?).** One-time worker job, `--dry-run` first: for each trainee whose
`weightHistory` has an undated entry not at index 0, reorder with `sortIsoWeighIns` and set `currentWeight` to the
latest dated entry. Entries already cut by the 60 cap cannot be recovered. Runs on Hetzner, not Vercel.

**Tests:** history with `"התחלה"` first + agent weigh-in → start entry stays first, `currentWeight` updates, 70
existing entries are all kept; check-in without weight takes the history weight of that date.

## 2. `upsert_custom_food` edit wipes units, barcode, brand, category (HIGH, data loss)

**Now:** mcpPrefs.ts:214-221 passes only the agent's fields; `buildSanitizedCustomFood` rebuilds units from the
default serving and resets category/brand/barcode when omitted.

**Fix:** on edit (`existing` set), merge before building: for each of `brand`, `category`, `barcode`, `units`,
`defaultServingLabel`, `defaultServingGrams`, use the agent's value when the field is present in the input, else
the existing one. To let the agent clear a field on purpose, accept an explicit empty string for `brand` /
`barcode` (document it in the tool description). Keep the existing barcode validation; a changed barcode must
still pass it. Tool description: "omitted fields keep their current value".

**Tests:** create food with 3 units + barcode + brand, edit calories only → all kept; barcode search still finds
it; `brand: ""` clears the brand.

## 3. Acknowledging coach edits: alerts stay, restore cards vanish (HIGH)

**Now:** `markCoachEditsSeenForAgent` (mcpChat.ts:230-241) and `acknowledgeCoachEdits` (mcpCoachEdits.ts:110) clear
the badges but do not dismiss `coachMealAlerts` for that meal, and they empty `pendingCoachDeletedItems`, which
drive the app's "הוסר ע״י… לחץ לשחזור" cards. The app (data/route.ts:2302-2322, mode `badges`) does the opposite:
dismisses the alerts, keeps the pending deleted items.

**Trap:** the coach-edit gate (`unseenCoachEdits`, mcpCoachEdits.ts:45-50) treats every pending deleted item as
unseen. Keeping them as the app does would block whole-meal agent operations (restore) on that meal forever.

**Fix:**
- Both functions: dismiss `coachMealAlerts` where `date` and `mealSlotId` match (`dismissed: true,
  shownOnJournalVisit: true`, same as the route), and keep `pendingCoachDeletedItems`.
- Record that the user saw the removals: new `coachEditState.removedSeenAt` (ISO). The gate ignores pending
  deleted items with `deletedAt <= removedSeenAt`. Add the field to the `/api/data` meal sanitizer, and have the
  app's own badges mode set it too, so app and agent agree.
- Same atomic write; no extra load.

**Tests:** coach deletes an item and edits another, agent calls `mark_coach_edits_seen` → alert dismissed, restore
card data still there, a following `restore_meal_history` is not blocked; a NEW coach deletion after that blocks
again.

## 4. `commit_ai_analysis` drops per-item AI data (MEDIUM) → correction session

**Now:** `compact`/`expand` (mcpAi.ts:52-78) keep name, grams, macros, per100g, catalog id. Every photo item
becomes `visual-estimate`, unit is always "גרם", components cut to 12 while the parent keeps its macros.

**Fix:** carry `inputConfidence`, `unitLabel`, `quantity`, `fromUserText` (short keys in `CompactItem`, values
whitelisted/clamped). Components: use the same cap as the route; if items are cut, recompute the parent macros
from what is kept, never leave a parent whose total differs from its parts. The signed proposal travels through
the agent: keep it compact (no prep text, no images) so the token stays small.

## 5. AI commit recorded as a manual add (MEDIUM) → correction session

**Fix:** history kind `ai_analyze` with a minimal `aiDetail`: prompt cut to 200 characters, photo count, engine.
No image data, no URLs. `aiSuggestedExtras`: return them to the agent in `analyze_meal` (names + kcal only) and
store them like the UI only if the user accepts them through a commit (follow-up, not required now).

## 6. `analyze_meal` has no meal context (MEDIUM) → correction session

**Fix:** optional `date` + `meal_slot_id` inputs, passed to the route as the UI does (`traineeId`, `date`,
`mealSlotId`), so the route's "do not duplicate items already logged" context applies. The route loads the
trainee itself: check that this does not add a second full load per call on top of the MCP read; if it does,
pass the already-loaded day through `callAppRoute` instead of a re-read.

## 7. Workout does not switch the day type; no tool for the day type (MEDIUM)

**Now:** the app sets the day type to `workout` when a workout is marked done and the coach uses the split
(`enableWorkoutRestSplit`, TraineeMobileView.tsx:2064-2068). `log_metrics` does not; no MCP tool sets the type.

**Fix:**
- `log_metrics`: when `workout.completed === true` and `t.enableWorkoutRestSplit`, set `dayType: 'workout'` in the
  same write. Never switch back to rest automatically (the app does not either).
- New tool `set_day_type` (scope `diary:write`): `date`, `day_type: 'workout' | 'rest'`, idempotency key. Same date
  guards as other writes (`agentWrite`). Refuse with a clear message when the trainee has no split
  (`enableWorkoutRestSplit` false): the type does not change targets then. Response: the new day type and the
  day's targets, so the agent can tell the user that the meal targets changed.
- Descriptions: `log_metrics` mentions the switch; routing line in the server instructions only if it fits in
  2000 characters (test-enforced).

**Tests:** split on → workout done flips the day to workout; split off → no change; `set_day_type` on a blocked
date → DATE_BLOCKED.

## 8. `log_saved_meal` does not copy the saved meal's photo (MEDIUM)

**Now:** the app copies `preset.photoDataUrl` to the meal when the meal has no photo (AddMealDrawer.tsx:5757).

**Fix:** same rule, with one guard: copy only when the value is a URL on our own media hosts (the existing
own-host check used for meal photos). If it is a `data:` URL (old presets), skip it: copying base64 into the
trainee row costs storage and FOT on every later read. Never copy when the meal already has a photo.

**Tests:** preset with a host URL photo → meal gets it; with a data URL → not copied; meal with a photo → kept.

## 9. `log_water` skips the date guards (LOW impact, rule bypass)

**Now:** mcpWater.ts:96-110 checks blocked dates only; it skips the observation-day and active-window checks that
every other write gets in `agentWrite` (mcpDiary.ts:484-497). It also only adds, and only for today.

**Fix (now):** run the same guard function as `agentWrite` (extract it if needed; do not copy it).
**Fix (DECISION, later):** optional `date` within the open window, and a way to correct a mistake
(`mode: 'add' | 'set'`, default `add`; `set` writes the total in ml). Both change the tool's contract, and `set`
needs its own idempotency fingerprint (`set:<date>:<ml>`) so a retry cannot double-apply.

**Tests:** observation-restricted day and a date outside the window → refused with the same codes as food.

## 10. `add_food_item` misses the app's side effects (LOW)

**Now:** the app records food history (`/api/food/history` → `recordUserFoodHistorySql`), puts the brand into
the item name, keeps the real unit label, and sets source `barcode` for barcode adds (AddMealDrawer.tsx:1628-1656,
2718-2759). The agent's foods never show under recent foods.

**Fix:**
- After a successful commit (not in replays), fire-and-forget `recordUserFoodHistorySql` for catalog items only:
  one small SQL write, errors swallowed, no trainee reload.
- Name with brand like the app when the catalog item has a brand and the name does not already contain it.
- Optional `unit_name` + `quantity` (a unit from the catalog item's own units in `search_food`); grams stay the
  source of truth for macros, the unit is display only.
- Optional `via_barcode: boolean` → source `barcode` (the agent knows when it used a barcode search).

**Tests:** catalog add → appears in `/api/food/history` GET; replay does not add a second history row.

---

## Not in this round (kept in docs/GAPS.md)

Restoring a single coach-deleted item, clearing sleep, photo cap 8 vs 16 and photo history entries, favorites cap,
saved-meal `useCount`, `aiMealReady` default. (Saved-meal management and grouping items into a dish were done later:
docs/specs/DISH_GROUPING_SPEC.md, GAPS H59.)

## Order

1 → 2 → 3 (data correctness first, each its own commit with tests), then 7, 8, 9, 10. Items 4-6 in the correction
session. After each item: `npm test`, `npm run build`; after the round: the manual routing check in
docs/AGENT_ROUTING_EVAL.md.
