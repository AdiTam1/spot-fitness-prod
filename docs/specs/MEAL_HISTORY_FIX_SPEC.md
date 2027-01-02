# Meal history: fixes and missing records

Status: **phase 1 implemented on branch 2027-01-01** (`src/lib/mealPhotoHistory.ts`, `mealHistoryCache.ts`, `historyTime.ts`; tests `mealVersionsRoute.test.ts`, `mealHistoryClient.test.ts`); phases 2 and 3 are not. (Written 2027-01-01 against `2aff793`; line numbers are from that commit, re-check before editing).
Covers GAPS section V (V1-V11). Order of work: phase 1 (data loss, complete versions, wrong display), phase 2 (smaller missing records), phase 3 (optional).

The server and helper parts marked **[proto]** were built in a throwaway worktree and run against the real route handlers
(local-file store); results are in "Verification". The client parts were **not** prototyped.

## Guiding rule (owner, 2027-01-01)

**The history shows exactly what the meal was at each point, and it is always possible to go back to it.** This covers the newest 45 events of a meal; beyond that the oldest version is dropped (V9c). A photo removed from a meal
stays in the history. Photos are never copied: the history points to the one stored file.

"What the meal was" = food, meal time, photos and the description. Coach feedback, chat and AI suggestions are not part of a version.

## Ground rules

1. **No new endpoint, no new polling, no migration, no new env var.** All data stays in the meal JSON inside `trainees.logs`.
2. **FOT (10 GB/month):** nothing heavy goes into the windowed sync. Photo keys and descriptions of old versions are dropped from the lite copy.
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

## V1 + V2 + V9a + V9b. Complete versions, photos by pointer (HIGH) [proto]

**Cause of V1/V2.** `extractGranularTraineeMutation` (`src/lib/traineeSanitize.ts:711-716`) omits `photoStore` / `history` when unchanged, to
save bytes. That is right and stays. `recordTraineeMealDiffsToHistory` (`src/app/api/data/route.ts:348`) reads the missing field as "none".
**Cause of the gaps.** An event stores food and time only, so photos and the description cannot be shown or brought back.

### Data model

`meal.photoStore` already is the right structure, a map *key → storage URL*, and becomes the meal's **photo registry**: every photo the meal
or any of its events uses, once. Two small fields on events that have `itemsSnapshot`:

```ts
photosSnapshot?: string[];    // registry keys, in display order; [] = no photos; undefined = not recorded (old event)
photoNoteSnapshot?: string;   // '' = no description; undefined = not recorded
```

Why keys and not URLs in each event: a URL is about 120 characters and would repeat in up to 45 events, and `mediaOffload` replaces an inline image by its storage URL **inside `photoStore`** (`mediaOffload.ts:163`), so keys stay valid by themselves.

**No duplicates:**
- `registerPhotos(store, urls)`: a URL that is already in the registry keeps its key (look up by value first). `mergeMealPhotoStore` (`mealHistory.ts:97`) needs the same lookup: after an offload it would add a second key for the same photo.
- A stale client that resends the inline bytes of an already offloaded photo gets the existing key, and the meal keeps the storage URL.
- Out of scope: the user uploading the same picture again from the phone makes a new file (`sign-upload` uses random names). Detecting that needs hashing on the device, for little gain.

### One write point

New `src/lib/mealPhotoHistory.ts` with `sealMealHistories(prev, next)`, called right after `rehydrateLiteHistories` in its three places in
`serverStore.ts` (`:1198`, `:1351`, `:1379`). So app, coach, AI, agent and rollback writes all get the same behaviour. For each **changed** meal:

1. `history` omitted → keep the stored one (V2).
2. Registry = stored ∪ sent (V1). The stored value wins, except an inline image replaced by its storage URL.
3. Register the photos of the previous and of the new meal.
4. Stamp the newest new version event (has `itemsSnapshot`, kind not `conflict_*`) with the photos and description of the meal as saved. **Always computed on the server**; values sent by a client on a new event are ignored.
5. **State before (V9b):** when the meal had food but no version event, or had photos / a description and its newest version event does not record them, insert one `baseline` event, "המצב לפני השינוי", 1 ms before the new one, with the full previous version. This happens once per old meal, so the first edit after the release cannot lose what was there.
6. Drop registry entries that neither the meal, its `photoMetas`, nor any remaining event (`photosSnapshot`, `aiDetail.photos`) uses. In practice only when an event leaves the 45 limit: a removed photo that only that oldest version used leaves with it.
7. Keep the newest 45 events (V9c).

Unchanged meals are skipped by reference. Keep it pure except for ids and times, because the updater can run again after a conflict.

### Live photos vs registry (required in the same release)

`resolveMealPhotos` (`mealHistory.ts:717`) also returns everything in `photoStore`. With a complete registry, every removed photo would come
back to the meal. New rule: when `photoDataUrls` is an array (also an empty one) it **is** the meal's photo list; the registry is a fallback only for old meals without the array. The client needs no removal signal: removing a photo is simply saving the list without it.

`removeMealPhotoForAgent` (`mcpPhotos.ts:101`) today also deletes the photo from `photoStore`; it must stop doing that.

### Photo / description change without food change (V9a)

Kind `details_edit`, written by the server only, a full version event like the others, with a summary such as "הוסרה תמונה · התיאור השתנה".
`buildDetailsEditEvent(prev, next, actor)` counts by registry key, so an offloaded image does not look new. Called where the actor is known:
- trainee save, in `recordTraineeMealDiffsToHistory`, when the save brings no event of its own;
- coach save, in the "nothing changed" return of `applyCoachDiffToMeal`, keeping `changed: false` (no alert, no push);
- agent: `addMealPhotoForAgent`, `removeMealPhotoForAgent`, `setMealPhotoNoteForAgent`, with `deviceId: AGENT_DEVICE_ID`.

`buildCompactMealTimelineForAi` skips `details_edit` and `baseline`, so the 8-event prompt window does not lose real edits.

### Going back

`mealStateAt(meal, event)` returns food, time, photos and description of that version. Used by `rollback-meal-history` (`route.ts:2980`, trainee and coach) and `restoreMealHistoryForAgent` (`mcpDiary2.ts`). For an old event without `photosSnapshot` the current photos and description stay, and the button says so: "(תמונות לא תועדו בגרסה זו)". The version left behind is already the newest event, so going back can itself be undone.

`doesMealMatchHistorySnapshot` must also compare photos and description when recorded; otherwise "החזר למצב זה" is hidden for versions that differ only in those.

Conflict events: `buildConflictHistoryEvent` gets the photos and description of the version that was set aside (registered in the same store). `sealMealHistories` leaves those fields alone on `conflict_*`.

### Seeing what was

**Changed by the owner (2027-01-02): always open, no "מה היה בארוחה" button.** Items equal to the version before are folded under "פריטים שלא השתנו (N)" (`splitVersionItems`); changed ones are only in the change lines. The meal time is plain text, with "(קודם: …)" only on a real change; the default time of a first save is not reported as a change, and the arrow of old events is removed when shown (`historySummaryText`). Original text: In `MealHistoryPanel`, each version event gets "מה היה בארוחה": the full food list with grams and calories, meal time, description and photos, from the already loaded full history (no extra request). Photos load only when this is opened. Compared with the previous version, a removed photo is marked "הוסרה".
An event with photo metas whose URL cannot be resolved shows "התמונה כבר לא שמורה".

### Files are safe

Nothing deletes a meal photo's file when it is removed from a meal. The only scheduled deletion is of agent uploads (`planUploadSweep`, `mcpMedia.ts`): meal and chat uploads are kept while the path appears anywhere in `logs`, and the registry is in `logs`. Test this explicitly, since the history now depends on it.

### Limits

- Photos already detached from old events by V1 cannot be matched back. Guessing could show a wrong picture, so no backfill.
- An offline queue that merges several edits into one save: only the newest event records photos; the others say "לא תועדו".
- **A user cannot erase a photo completely:** after removal the trainee and their coaches still see it in the history. This follows from the guiding rule. If "delete forever" is wanted later: remove the key from the registry and delete the file, as a separate explicit action.

### Tests (route level)

Lite and full client meal: remove one photo, then all + change the description, then change food; then go back to each version, as trainee and as coach, and compare photos, description, time and food exactly; removed photos do not return to the meal after a sync; registry size stays at the number of distinct photos; inline → offloaded → stale resend keeps one key; forged `photosSnapshot` is ignored; old meal → one `baseline`, restorable; conflict version restores its own photos; `lite` / `historyLite` never stored; the agent sweep keeps the file of a removed photo.

Existing tests that change on purpose:
- `aiMealHistorySync.test.ts:338`, first case: expects the union of live photos and `photoStore`.
- `traineeInputLimits.test.ts:176`: expects an empty `photoStore`; it now holds the one allowed photo. Keep asserting that the foreign URL is not there.
- `mcpDiary.test.ts` "C3: only the cooking oil...": writes a meal without `history` to reset it; that now keeps the stored events. Use an unused slot.
- If V9b adds a `baseline` in `mealHistoryFixes.test.ts` N2 / N10 (pure helpers), the implementation put it in the wrong place: it belongs to the write point only.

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

More important now, because a rollback also replaces photos and the description: an unsaved photo or text counts as an unsaved change.

- **Changed by the owner (2027-01-02):** no question. The rollback runs at once and shows the app's undo toast (`showUndoToast`). "בטל" rolls back to the version right under the rollback event (`mealRollbackResult`) and restores the unsaved draft. The toast leaves on a new edit, on closing, or when the meal changes elsewhere.
- A rollback that arrives from another device or an agent (drawer effect `:1651`) still replaces the draft, now with a toast "הארוחה הוחזרה לגרסה קודמת ממכשיר אחר" when there were unsaved changes.
- `rollback-meal-history`: set `notFoundSnapshot = false` at the top of the updater (stale flag after a CAS retry).

## V11. Date-bound tests

`cardioRobustness.test.ts:184` uses fixed dates (`2026-11-29`) and reads through the 14-day sync, so it fails once the date leaves the window. Use dates relative to today, as the other route tests do. Do this first, so phase 1 starts from a green suite.

---

# Phase 2: missing records

V9a (photo and description changes) and V9b (state before the first event) moved into the V1 section: they are the same mechanism.

## V9c. The 45 limit: no change (owner decision, 2027-01-01)

The limit stays 45 events per meal, and the event that is dropped is always **the oldest one**. That is what the code does today, so nothing is built here.
Withdrawn: pinning the first event, raising the limit to 100, and the change to the stale-check boundary that pinning needed.

The write point (V1 section, step 7) must follow the same rule after it adds a `baseline`: sort newest first, keep the first 45. Use the existing `MAX_MEAL_HISTORY_ENTRIES_MERGED`, no new number.

**Test.** 46 events → only the oldest is gone; the newest 45 versions can all be restored, photos included.

## V9d. What changed inside a dish [proto]

`computeMealItemChanges`: for an updated dish append up to 3 component changes to `summary` (then "ועוד N"), at most 160 characters in total (the limit `conflictDetail` already uses): "100g · 100 קק״ל · 2 מרכיבים · אורז 50g ← 30g · עוף 50g ← 70g". Matches components by id; covers grams, rename, added, removed. Text only, no new field. The conflict dialog gets the same text for free. Check the arrow direction on a phone in RTL; if it is unclear use "מ-50g ל-30g".

---

# Phase 3: optional

## V9e. Moves between meals

`onSaveMeal` / `SaveMealFn` / `handleSaveMeal` get one last optional parameter `opts?: { move?: { direction: 'out' | 'in'; date: string; slotName: string } }` (`TraineeMobileView.tsx:4332` forwards arguments by position and must pass it on). Source (`handleCompleteMealMove`, `page.tsx:5232`): summary "הועבר לצהריים (31.12)", and the removed change gets `movedToMeal: { date, mealSlotId, name }`, which hides "שחזר" (restoring would count the food twice). Target (drawer save, `useMealCardClipboard`): "הודבק מארוחת בוקר (31.12)", worded as pasted because the source removal can still be refused. Trainee only: on a coach save the server writes its own event.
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

Starting threshold (judgement, not measured): act when p95 of `row_bytes` is above 3 MB **and** history is more than half of `logs`.

**Never delete versions to save space; that breaks the guiding rule.** (An earlier draft of this spec proposed thinning old snapshots; withdrawn.) The lossless way: store each distinct food item once per meal and let snapshots point to it, the same idea as the photo registry. Most of a snapshot is items that did not change. Not now: it touches every reader of `itemsSnapshot`.

Not planned: history of water, sleep and steps (volume without a clear use).

---

# FOT summary

| Change | Effect per use (gzip) |
|---|---|
| No full-history request on opening a meal without AI scans | about −1 to −2 KB and one function call fewer |
| Rollback / restore answer reused | −1 to −4 KB, one call fewer |
| `mark-coach-meal-edits-read` lite | −0.1 to −1.4 KB |
| Registry in the sync: a photo still in the meal | about +15 bytes, only when that section is sent |
| Registry in the sync: a photo removed from the meal | about +40 bytes each (46 for 1, 375 for 10) |
| Photo keys + description per version | 0 in the sync (dropped from the lite copy); 36 bytes for 7 events in the full history |
| The pictures themselves | not copied; loaded only when a version is opened. With the R2 redirect only the small redirect passes through Vercel |
| `details_edit`, `baseline`, component text in the sync | short text per event, food snapshot only for the newest version |

Expected net: lower or equal. It depends on real usage, which was not measured; compare `/api/data` calls with action `meal_history` in telemetry before and after.

# Rollout

1. V11, then V1-V8 in one release, including V9a and V9b (the registry must not ship without the new `resolveMealPhotos` rule).
2. V9d in a later release. V9e optional.
3. Transition: an old open tab still shows registry photos as live ones. A removed photo can reappear there, and a save from that tab puts it back in the meal, until the tab reloads. An old tab also does not know `details_edit`, so a note-only save can get one extra conflict question. Nothing is lost in either case.
4. Reverting the code is safe: new kinds fall back to the raw kind name, extra fields are ignored. After a revert V1 is back: a trainee save erases the registry, and with it the photos of past versions. Prefer a forward fix.

# Files

`src/app/api/data/route.ts`, `src/app/page.tsx`, `src/types/nutrition.ts`; `src/lib/`: `mealHistory.ts`, `mealHistoryMerge.ts`, `mealHistoryLite.ts`, `staleLogsGuard.ts`, `conflictDetail.ts`, `aiExplanation.ts`, `mcpDiary2.ts`, `mcpPhotos.ts`, new `mealPhotoHistory.ts`, `mealHistoryCache.ts` and `historyTime.ts`; `serverStore.ts`; `src/components/`: `MealHistoryPanel.tsx`, `AddMealDrawer.tsx`, `TraineeMobileView.tsx`, `useMealCardClipboard.tsx`, `ui/ConflictDecisionDialog.tsx`.
Extend the architecture guard at `scripts/architecture-guards.test.mjs:402`: `sealMealHistories(` in all three write points. Update ARCHITECTURE (sync section) and GAPS V when done.

# Manual QA (add to `docs/MANUAL_QA.md`)

- [ ] Scan a meal with a photo, correct it with a second photo, change grams, reopen: both events show their own photo.
- [ ] Remove a photo, save, reload: it is not in the meal, and it is visible in the history version it belonged to.
- [ ] Go back to that version: food, time, photo and description are exactly as they were. Go back again to the later one: the photo is gone again.
- [ ] Roll back, then change only the description: all events are still there.
- [ ] An AI event and a manual edit made in the same minute show the same hour.
- [ ] Airplane mode → history tab: message and "נסה שוב"; back online it loads.
- [ ] Open a manual-only meal with the network panel open: no `mealHistory=1` request until the history tab.

# Verification of this spec

| Check | Result |
|---|---|
| Prototype 1 (V3, V4, V6, V9d) | all scenario tests pass |
| Prototype 2 (registry, versions, write point): remove photos / change description / change food and go back to each version as trainee and coach, old meal, offload, stale resend, forged record, file sweep reference | all scenario tests pass |
| Cost of the write point, one changed meal in a 365-day row | 1.3 ms |
| Type check and architecture guards, prototype 2 | clean, 43/43 |
| Full unit suite, prototype 2 (1495 tests) | only the 3 tests named in the V1 section and the 3 already failing cardio subtests (V11) fail |
| Measurement query | runs on Postgres 16, including null rows and days without meals |
| Not verified | both prototypes together; all client UI (V5, V7, V8, version view, V9e); `details_edit` on a coach save and on agent add / note; photos of conflict versions; the version comparison with photos; the third write point (`persistUpdatedStateDiff`); the dated rollback text, the summary wording of V4 and the 503 of V5; real devices; production data and real transfer volume |
