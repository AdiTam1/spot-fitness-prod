# Meal history: fixes and missing records

Status: **spec only, nothing implemented** (written 2027-01-01 against `2aff793`; line numbers are from that commit, re-check before editing).
Covers GAPS section V (V1-V11). Order of work: phase 1 (data loss + wrong display), phase 2 (missing records), phase 3 (optional).

The server and helper parts marked **[proto]** were built in a throwaway worktree and run against the real route handlers
(local-file store); results are in "Verification". The client parts were **not** prototyped.

## Ground rules

1. **No new endpoint, no new polling, no migration, no new env var.** All data stays in the meal JSON inside `trainees.logs`.
2. **FOT (10 GB/month):** nothing heavy goes into the windowed sync. New event fields are counts and short text; the lite copy drops the rest.
3. Writes stay inside `updateTraineeAtomic`; `rehydrateLiteHistories` is not touched. No `getServerDbState` in any path here (iron rule 1).
4. History events are immutable once stored. New data goes on new events, or on a new event *before* it is first stored.
5. One helper per rule, in `src/lib/` (app, AI route and MCP share it). UI text Hebrew, code English.
6. Old client + new server and new client + old server must both work (open tabs survive a deploy).

## Measured sizes (gzip, synthetic 6-item meal, what the transfer really costs)

| Events in the meal | Full history | Full rollback answer | Same answer, lite |
|---|---|---|---|
| 3 | 1.1 KB | 1.3 KB | 1.2 KB |
| 8 | 1.6 KB | 1.7 KB | 1.5 KB |
| 20 | 2.5 KB | 2.6 KB | 2.0 KB |
| 45 (cap) | 4.3 KB | 4.4 KB | 3.0 KB |

`photoStore` with 2 photos adds about 30 bytes to a meal (its URLs already appear in `photoDataUrls`). Bodies only, HTTP headers not included.

What follows from it:
- **Rejected: fetching only the missing events (`?ids=`).** One event is already 0.8 KB, so a typical meal would save about 0.7 KB, for a second response mode to maintain.
- **Rejected: a lite rollback / restore answer.** The user is in the history tab, so the full history would be requested right after it: one more request and more bytes.
- **Accepted: do not ask at all when it is not needed, and reuse full data we already received** (V5).

---

# Phase 1

## V1 + V2. A trainee save erases `photoStore`, or the whole history (HIGH) [proto]

**Cause.** `extractGranularTraineeMutation` (`src/lib/traineeSanitize.ts:711-716`) omits `photoStore` / `history` when unchanged, to save
bytes. That is right and stays. `recordTraineeMealDiffsToHistory` (`src/app/api/data/route.ts:348`) reads the missing field as "none".

**Rule.** On a trainee save, a field that is **omitted keeps the stored value**.

**Server change**, in `recordTraineeMealDiffsToHistory`, per slot:

1. Before the cleaned meal is built, compute `finalPhotoStore` = stored store + the client's guarded store (if sent), minus removed photos (below); `undefined` when empty.
2. Use it in both places that build a stored meal: `baseMeal.photoStore`, and the final `if (nextMeal && cleanNextMeal)` branch, which today has no `photoStore`.
3. Add to that branch's condition: `history` omitted while the stored meal has one, or `photoStore` omitted while `finalPhotoStore` exists, or a removal signal is present. Without it the raw meal is stored (this is V2).
4. **Do not copy the stored `photoStore` into `nextMeal` up front.** `resolveMealPhotos(nextMeal)` would then see the old photos as if the client had sent them.

Coach saves: in both returns of `applyCoachDiffToMeal` (`src/lib/mealHistory.ts:499`, `:610`) replace `nextMeal.photoStore || prevMeal?.photoStore` with the same helper, so a coach client holding an older store cannot drop a newer scan.

Helper, in `src/lib/mealHistory.ts`:
`mergeStoredPhotoStore(prev, incoming, removedUrls, liveUrls): Record<string, string> | undefined`, capped at the existing 20 entries. At the cap, drop the oldest keys that are not in `photoMetas`.

### The trap: removed photos must not come back

Today a photo the trainee removes disappears only *because* of V1. `resolveMealPhotos` (`mealHistory.ts:717`) also returns everything in
`photoStore`, so fixing V1 alone would bring every removed photo back. Two changes, both required:

- **`resolveMealPhotos`:** when `photoDataUrls` is an array (also an empty one) it is the meal's photo list; `photoStore` is a fallback only for a meal without the array. This changes an existing assertion on purpose: `aiMealHistorySync.test.ts:338` ("resolves photos from ... and falls back"), first case, expects the union today.
- **Explicit removal signal:** transient `LoggedMealEntry.removedPhotoUrls?: string[]` ("never stored", like `historyLite`), at most 16 strings. The server deletes those values from `photoStore`, ignores a URL that is still in the saved photos, and strips the field in **every** path that stores a client meal (trainee, both `applyCoachDiffToMeal` returns).

Why a signal and not "stored minus sent": the drawer shows at most 8 photos (`allMealPhotos`, `AddMealDrawer.tsx:4311`) while a meal may hold
16, and a stale client may not know a new scan's photo. Inferring would delete history photos nobody removed.

**Client.** `AddMealDrawer` already has `removedPhotoUrls`. Add one last optional parameter to `onSaveMeal` / `SaveMealFn` / `handleSaveMeal`:
`opts?: { removedPhotoUrls?: string[] }` (also used by V9e). `handleSaveMeal` always sets the field from `opts`, so a value left in local state is not resent. It is part of the meal object, so the offline queue and the full-save path carry it unchanged.
`TraineeMobileView.tsx:4332` forwards arguments by position: it must forward `opts` too.

**Product rule (default, owner may change):** a photo the user removes also leaves the history. This matches the agent tool (`removeMealPhotoForAgent`) and what users effectively get today. The event still says a photo was there.

**UI.** When an event has photo metas but no URL can be resolved, show one muted line "התמונה כבר לא שמורה" instead of nothing.

**Not repairable:** photos already detached from old events. The files and the meal's photo list remain, but which scan each belonged to was stored only in the lost map. Guessing could show a wrong picture, so no backfill.

**Tests (route level).** For a lite and a full client meal: item edit, note-only, photo-only, extras-only each keep `photoStore` and all events with snapshots; removal (one, and all) leaves the store and does not return after a sync; a stale removal of a still-used URL is ignored; `removedPhotoUrls` / `historyLite` / `lite` are never stored; the coach path behaves the same; a replay from the offline queue is idempotent.

## V3. Event times in UTC (MEDIUM) [proto]

- `formatHebrewTimeLabel` (`mealHistory.ts:30`): add `timeZone: 'Asia/Jerusalem'`.
- New `src/lib/historyTime.ts`: `historyTime(ev)` = Israel time from `ev.timestamp`, falling back to `ev.timeLabel` when the timestamp is invalid. Move `formatDayHe` / `formatTimeHe` there from `ConflictDecisionDialog.tsx:19` and re-export them from the dialog (a test imports them from it).
- Read through `historyTime` wherever `timeLabel` is shown: `MealHistoryPanel.tsx:280`, `aiExplanation.ts:73` (explanation panel), `mealHistory.ts:703` (AI prompt timeline), `mcpDiary2.ts:327`, and the rollback summaries (`route.ts:3050`, `mcpDiary2.ts:376`), which get the date too: "הוחזר למצב מ-31.12 09:10".

Old events are repaired on display, no data change. Old rollback *summaries* keep the wrong hour inside their text; not rewritten.

**Tests.** Run with `TZ=UTC`: 22:30Z shows 00:30 of the next day; a summer date (UTC+3); an invalid timestamp falls back.

## V4. "שחזר" adds the item again (MEDIUM) [proto]

**Server** (`restore-coach-deleted-item`, `route.ts:2791`): if an item with that id is already in the meal, change no items, drop the stale notice, answer the existing **409 `ITEM_ALREADY_IN_MEAL`** with "הפריט כבר בארוחה". The client already applies the returned meal on 409 (`page.tsx:5400`). Reset the new flag at the top of the updater like its neighbours (CAS retry). Restoring again after deleting again stays allowed. The `restored-...` id branch becomes unreachable; remove it.

**Summary text:** "ע"י מאמן" only when the item came from a coach notice or the event's `actorRole` is not `trainee`; otherwise "שחזור פריט שהוסר: X".

**Panel:** hide the button when the id is in `meal.items` or in a component of one.

**Client:** treat this 409 as information (neutral toast), not "השחזור נכשל".

**Limit:** duplicates created before the fix have another id and stay; they can be deleted by hand.

**Tests.** Twice → 200 then 409 with an unchanged item count; delete again → 200; the notice path; trainee-removed vs coach-removed text; an item inside a dish still gives the existing 409.

## V5. Silent failure, and fewer downloads (MEDIUM)

Today the full history is requested on every meal open, also for a meal that never had an AI scan, and a failure shows nothing.

**Cache:** move `FULL_HISTORY_CACHE` from `AddMealDrawer.tsx:600` to `src/lib/mealHistoryCache.ts`:
- key `traineeId|date|slot`, value = full events; at most 30 meals, oldest out; cleared in `handleLogout` next to `clearStepsHistoryCache()`;
- `needsFullHistory(clientHistory, cached)` = some event has `lite: true` and its id is not in the cache. Events created on this device are full, so they never trigger a request;
- after a successful answer remember the lite-id signature that was asked; if an id is still missing (not stored any more), do not ask again until the signature changes. This also removes the race where a request overtakes the save and its answer was cached as complete.

**When to ask** (drawer open and `needsFullHistory`): the history tab is active, **or** an explanation was requested (`aiExplRequest`), **or** an event has `aiDetail.hasExplanation` (the (i) icons need it). A meal with only manual edits asks for nothing until its history tab opens.

**Reuse:** `applyServerMeal` (`page.tsx:5360`) puts the full history of a rollback / restore answer into the cache, which saves the request that follows today after the next sync.

**`mark-coach-meal-edits-read`** returns the whole meal (`route.ts:2580`): return `liteMeal(...)` [proto]. It runs when a trainee views a coach edit, with no history tab involved.

**States in the tab:** `loading` → one line "טוען היסטוריה מלאה..." above the lite list; `error` → "לא הצלחנו לטעון את ההיסטוריה המלאה. חלק מהפרטים חסרים." + "נסה שוב"; offline → "אין חיבור. מוצגת היסטוריה חלקית." Retry only on tap or on re-entering the tab. **No automatic retry loop.** While not ready, the retry button of a failed scan is disabled (its draft is not loaded).

**Server:** a DB failure is answered as 404 today (`route.ts:932`, `.catch(() => null)`). Answer 503 `transient: true` for a thrown error and keep 404 for a real miss.

**Tests.** Pure tests of the cache module (needs / does not need / missing id does not loop / eviction / clear); route: 503 vs 404.

## V6. Wrong "known version" after a conflict (MEDIUM) [proto]

- `decideStaleMeal` (`staleLogsGuard.ts:38`): skip `conflict_override` and `conflict_discard` when choosing the client's newest known snapshot.
- `liteMealHistory` (`mealHistoryLite.ts:52`): the one snapshot it keeps must follow the same rule.
- One exported helper `isMealStateSnapshot(ev)` in `mealHistoryMerge.ts` for both. If no such event exists: today's `accept_and_snapshot`.

**Also:** the set `ai_failed, conflict_discard` is copied in three files (`mealHistoryMerge.ts:14`, `staleLogsGuard.ts:18`, `conflictDetail.ts:75`). Export `NON_CONTENT_KINDS` once and, **already in phase 1**, include the phase 2 kinds `details_edit` and `baseline`, with their `KIND_LABELS`. Reason: a client that does not know a kind as non-content may send its id as "the newest change I saw", and a note-only save would then get a false 412.

**Tests.** Untouched meal after "keep mine" + newer coach edit → `keep_stored`, with a full and a lite client history; a really edited meal → still `accept_and_snapshot`.

## V7. No dates (LOW)

Day separators in `MealHistoryPanel` by **Israel** date of `timestamp`: "היום", "אתמול", else `formatDayHe`. Shown also when all events are on one day if that day is not the meal's date (edited later). Pass `mealDate` as a prop. No stored data.

## V8. Rollback drops unsaved edits (LOW)

- New prop `hasUnsavedChanges` (the drawer's `hasMealChanges`). With unsaved changes the first tap turns the button into "יש שינויים שלא נשמרו. להחזיר בכל זאת?" + "ביטול"; the second tap runs. Inline, **not** `window.confirm` (it freezes the storage timers, GAPS R). Without unsaved changes: one tap as today, because the previous version stays in the history.
- A rollback that arrives from another device or an agent (drawer effect `:1651`) still replaces the draft, now with a toast "הארוחה הוחזרה לגרסה קודמת ממכשיר אחר" when there were unsaved changes.
- `rollback-meal-history`: set `notFoundSnapshot = false` at the top of the updater (stale flag after a CAS retry).

## V11. Date-bound tests

`cardioRobustness.test.ts:184` uses fixed dates (`2026-11-29`) and reads through the 14-day sync, so it fails once the date leaves the window. Use dates relative to today, as the other route tests do. Do this first, so phase 1 starts from a green suite.

---

# Phase 2: missing records

## V9a. Photo and description changes [proto]

New kind `details_edit`, and a field on events: `details?: { photosAdded?: number; photosRemoved?: number; noteChanged?: boolean; prevNote?: string }` (`prevNote` ≤ 500 characters).

- **Written by the server only** (a client event of this kind is already rejected by `TRAINEE_CLIENT_KINDS`).
- Save with food changes too: put `details` on that save's new event, before it is stored. Otherwise: one `details_edit` event. No items snapshot, so no "החזר למצב זה" button.
- `photosRemoved` = URLs in the removal signal that were in the meal. `photosAdded` = count difference after removals, never a URL comparison (an inline image is later replaced by its storage URL and would look new).
- AI scans: unchanged, their photos are already in `aiDetail.photos`.
- Coach: same in the "nothing changed" return of `applyCoachDiffToMeal`, keeping `changed: false` (no alert, no push).
- MCP `addMealPhotoForAgent` / `removeMealPhotoForAgent` / `setMealPhotoNoteForAgent` (`mcpPhotos.ts`): same helper, `deviceId: AGENT_DEVICE_ID`.
- `liteEvent`: drop `prevNote`, keep the counts.
- `buildCompactMealTimelineForAi`: skip `details_edit` and `baseline`, so the 8-event prompt window does not lose real edits.
- Panel: "נוספו 2 תמונות · הוסרה תמונה · התיאור השתנה (קודם: "...")". Restoring a note or a photo is out of scope.

## V9b. State before the first recorded event [proto]

Only for a meal that has food and no history (old data). `withBaseline(prevMeal, history)` adds one oldest event, kind `baseline`, "המצב לפני השינוי הראשון שתועד", 1 ms before the first event, with the items snapshot, so it can be restored. Called in `appendMealHistoryEntry`, and in `recordTraineeMealDiffsToHistory` after the merge (there the client's own event is used, and a client `baseline` is rejected). The panel shows no actor name for it. Not written for new meals.

Three existing tests use meals with food and no history and count events; they must expect the extra event: `mealHistoryFixes.test.ts` N2 and N10, and the MCP parity test "C3: only the cooking oil comes out of a stuffed pepper".

## V9c. Always keep the first event [proto]

`capMealHistory(list)` in `mealHistoryMerge.ts`: over 45 → the newest 44 **and** the oldest. Replaces all three `slice(0, 45)` (append, prepend, merge). Also makes `firstEventAt` in the export reliable from now on (GAPS M2).

**Must change together:** the stale checks treat an event older than everything in a full client list as "trimmed, not unseen". With the first event kept, the *second* oldest event is trimmed first and would become a **false conflict**. Use the second-smallest time as the boundary in `isStaleAgainstEvents` and `isStaleAgainstOwnOtherDevice`.

**Tests.** 60 events → 45, first kept; coach event trimmed from a full client list → no conflict; a really unseen coach event → conflict; merge is stable when repeated.

## V9d. What changed inside a dish [proto]

`computeMealItemChanges`: for an updated dish append up to 3 component changes to `summary` (then "ועוד N"), at most 160 characters in total (the limit `conflictDetail` already uses): "100g · 100 קק״ל · 2 מרכיבים · אורז 50g ← 30g · עוף 50g ← 70g". Matches components by id; covers grams, rename, added, removed. Text only, no new field. The conflict dialog gets the same text for free. Check the arrow direction on a phone in RTL; if it is unclear use "מ-50g ל-30g".

---

# Phase 3: optional

## V9e. Moves between meals

`opts` of V1 gets `move?: { direction: 'out' | 'in'; date: string; slotName: string }`. Source (`handleCompleteMealMove`, `page.tsx:5232`): summary "הועבר לצהריים (31.12)", and the removed change gets `movedToMeal: { date, mealSlotId, name }`, which hides "שחזר" (restoring would count the food twice). Target (drawer save, `useMealCardClipboard`): "הודבק מארוחת בוקר (31.12)", worded as pasted because the source removal can still be refused. Trainee only: on a coach save the server writes its own event.
MCP already writes a similar text.

## V10. Stored size: measure first, no change now

This is database size and write cost, not FOT. Owner runs on production (read only; checked on Postgres 16 with sample rows):

```sql
with h as (
  select length((m.value -> 'history')::text) as raw, jsonb_array_length(m.value -> 'history') as n
  from public.trainees t
  cross join lateral jsonb_each(case when jsonb_typeof(t.logs) = 'object' then t.logs else '{}'::jsonb end) d
  cross join lateral jsonb_each(case when jsonb_typeof(d.value -> 'meals') = 'object' then d.value -> 'meals' else '{}'::jsonb end) m
  where d.key ~ '^\d{4}-\d{2}-\d{2}$' and jsonb_typeof(m.value -> 'history') = 'array'
)
select count(*) as meals, percentile_cont(array[0.5,0.95]) within group (order by n) as events_p50_p95, max(n) as events_max,
  percentile_cont(array[0.5,0.95]) within group (order by raw) as raw_bytes_p50_p95, pg_size_pretty(sum(raw)) as raw_total from h;
select percentile_cont(array[0.5,0.95]) within group (order by pg_column_size(logs)) as row_bytes_p50_p95,
  max(pg_column_size(logs)) as row_bytes_max from public.trainees;
```

Starting thresholds (judgement, not measured): act when p95 of `row_bytes` is above 3 MB **and** history is more than half of `logs`. Then: for meals older than 60 days keep snapshots only on the newest 10 events, the AI events and the oldest. A separate table only if that is not enough.

Not planned: history of water, sleep and steps (volume without a clear use).

---

# FOT summary

| Change | Effect per use (gzip) |
|---|---|
| No full-history request on opening a meal without AI scans | about −1 to −2 KB and one function call fewer |
| Rollback / restore answer reused | −1 to −4 KB, one call fewer |
| `mark-coach-meal-edits-read` lite | −0.1 to −1.4 KB |
| `photoStore` kept in synced meals | about +30 bytes per meal with 2 photos, only when that section is sent |
| `removedPhotoUrls` in a save | one URL per removed photo |
| `details_edit`, `baseline`, component text in the sync | short text per event, no snapshots except when it is the newest state |

Expected net: lower or equal. It depends on real usage, which was not measured; compare `/api/data` calls with action `meal_history` in telemetry before and after.

# Rollout

1. V11, then V1-V6 in one release (V1 must not ship without the removal rule and signal), V7-V8 with it.
2. Phase 2 in a later release, so open clients already know the new kinds (V6 "Also").
3. Transition: an old open tab sends no removal signal and resolves photos the old way, so a photo removed there can reappear until it reloads. No data is lost.
4. Reverting the code is safe: new kinds fall back to the raw kind name, extra fields are ignored. Photos that are overwritten after a revert are lost again (V1).

# Files

`src/app/api/data/route.ts`, `src/app/page.tsx`, `src/types/nutrition.ts`; `src/lib/`: `mealHistory.ts`, `mealHistoryMerge.ts`, `mealHistoryLite.ts`, `staleLogsGuard.ts`, `conflictDetail.ts`, `aiExplanation.ts`, `mcpDiary2.ts`, `mcpPhotos.ts`, new `mealHistoryCache.ts` and `historyTime.ts`; `src/components/`: `MealHistoryPanel.tsx`, `AddMealDrawer.tsx`, `TraineeMobileView.tsx`, `useMealCardClipboard.tsx`, `ui/ConflictDecisionDialog.tsx`.
Add an architecture guard: no `slice(0, MAX_MEAL_HISTORY...)` outside `capMealHistory`. Update ARCHITECTURE (sync section) and GAPS V when done.

# Manual QA (add to `docs/MANUAL_QA.md`)

- [ ] Scan a meal with a photo, correct it with a second photo, change grams, reopen: both events show their own photo.
- [ ] Remove a photo, save, reload: it does not return to the meal or the history.
- [ ] Roll back, then change only the description: all events are still there.
- [ ] An AI event and a manual edit made in the same minute show the same hour.
- [ ] Airplane mode → history tab: message and "נסה שוב"; back online it loads.
- [ ] Open a manual-only meal with the network panel open: no `mealHistory=1` request until the history tab.

# Verification of this spec

| Check | Result |
|---|---|
| Prototype: V1/V2 (lite + full client), removal, V3, V4, V6, V9a-V9d, cap boundary, coach save after a trainee note | all scenario tests pass |
| Type check and architecture guards on the prototype | clean, 43/43 |
| Full unit suite on the prototype | only the 4 tests named above (resolver rule, V9b x3) and the 3 already failing cardio subtests (V11) fail |
| Measurement query | runs on Postgres 16, including null rows and days without meals |
| Not verified | all client UI (V5, V7, V8, `opts` wiring, V9e); the coach-save `photoStore` merge; coach and MCP parts of V9a; the dated rollback text, the summary wording of V4 and the 503 of V5; real devices; production data and real transfer volume |
