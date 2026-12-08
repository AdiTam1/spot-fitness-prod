# Plan: stable ids for workout types (NOT executed)

Status: implemented. Phases 1-3 DONE (helpers; server stamping + coach catalog merge; readers: trainee chip by id, coach rename control, export, MCP `workout_type_ids` and day views, alert detector, architecture guard). Phase 4 DONE in a different form than first planned: NOT a bulk or lazy backfill (days are rarely rewritten, a bulk job is what the iron rules warn against) but a rename-time backfill: `stampRenamedWorkoutLogs` ties the trainee's pre-id days (old label, no id) to the type inside the same atomic update as the rename, the last moment the old label is still known. Days of a type that is renamed BEFORE this release, or logged with free text, stay label-only.

## 1. Verdict first

**Recommendation: do not implement now.** The audit for this plan found that the problem the change solves is much smaller than previously stated.

- Earlier claim: "renaming a type splits statistics". **Wrong for the current code.** Every weekly count and target uses `workoutLog.completed` only (`CoachDashboardView.tsx:4310`, `:6221`, `TraineeMobileView.tsx:778`, `:1911`). Nothing groups or filters by `workoutType`.
- What a rename actually breaks today:
  1. The trainee screen highlights the chosen chip with `todayWorkout.workoutType === wType` (`TraineeMobileView.tsx:2008`): after a rename the old day shows no selected chip.
  2. Coach alert text and `mealExport` print the stored string: they show the old name (harmless, arguably correct as history).
  3. `matchWorkoutType` rejects the old name when the trainee re-sends it (kept safe by the "current value is always allowed" rule in `traineeWorkoutTypeError`).
- The only real benefit of ids is future per-type reporting, which does not exist. Cost: a data-model change touching the trainee JSON, the full-save path, MCP, exports and old clients.

**Go condition** (any one): a per-type report/statistic is planned; coaches ask to rename types and expect history to follow; type localisation (non-Hebrew UI). Without one of these, skip.

If go: use the **additive, no-backfill design** below. Do not do a bulk data migration.

## 2. Where workout types live today (audited)

| Place | Shape | Note |
|---|---|---|
| `trainees.activity_targets` (jsonb column) | `workoutTypes: string[]` | max 15 items, each `sanitizeText(…, 40)` (`/api/data` `update-activity-targets`, ~line 3893) |
| `trainees.logs.__profile_meta.activityTargets` | same array, **duplicate copy** | loader prefers the embedded copy (`supabase.ts:307`); `schema.sql:183` syncs meta → column |
| `trainees.logs[date].workoutLog.workoutType` | free string, `sanitizeText(…, 60)` | optional |
| Defaults | `DEFAULT_WORKOUT_TYPES` in `workoutTypes.ts` | single source (guarded) |
| Readers | trainee UI, coach UI, MCP (`mcpDiary`, `mcpDiary2`), `coachAlertDetector`, `mealExport`, `traineeWritePolicy`, `traineeSanitize` | Android has no copy (verified) |

Pre-existing issues found while auditing (independent of this plan; add to GAPS if not fixing):
- P1. The coach list is deduplicated by exact string (`new Set`, `CoachDashboardView.tsx:4628`), while matching is case/space-insensitive. "Full Body" and "full body" can both exist; `matchWorkoutType` returns the first. Server `update-activity-targets` does not deduplicate at all.
- P2. Coach list limit is 40 chars per item, log limit 60: harmless, but inconsistent.

## 3. Design (additive, dual-field, no backfill)

Keep every existing field and add optional ones. Old data stays valid forever.

1. **Catalog**: `activityTargets.workoutTypeCatalog?: { id: string; label: string }[]`. The existing `workoutTypes: string[]` stays and is always derived as `catalog.map(label)` on write, so old readers (cached PWA, any old bundle) keep working unchanged.
2. **Ids**: defaults get fixed ids (`strength_a`, `strength_b`, `full_body`). Coach-created types get `wt_` + 8 random chars, generated server-side only, unique per trainee. Ids are never reused after deletion.
3. **Log**: `workoutLog.workoutTypeId?: string` next to the existing `workoutType` (label snapshot at write time).
4. **Write rule (server only)**: the server resolves the incoming `workoutType` label to a catalog id and stores both. Clients are never required to send ids, so old clients and the offline outbox keep working.
5. **Read rule**: display label = `catalog[id].label` if the id still exists, else the stored `workoutType` snapshot, else nothing. Selected-chip check compares ids when both sides have one, else falls back to case-insensitive label equality (today's behaviour).
6. **Rename** (coach): edit label in the catalog, keep the id, rewrite `workoutTypes`. Historic logs follow through the id. Logs without an id (all existing data) keep the old label: this is the accepted, explicit limitation.
7. **Delete type**: id disappears from the catalog; logs keep the id plus the snapshot label, which is the fallback. The existing "current value stays valid" rule extends to "same id stays valid".

Why no backfill: existing logs resolve by label (step 5), so they work untouched. A bulk rewrite of every trainee's `logs` jsonb gains nothing and risks the failure modes the iron rules exist for (57014 timeouts, egress, CAS conflicts).

## 4. Phases

- **Phase 0 – gate.** Owner confirms a go condition from section 1. Otherwise stop here.
- **Phase 1 – types and pure helpers.** `TraineeActivityTargets.workoutTypeCatalog?`, `DailyWorkoutLog.workoutTypeId?`. In `workoutTypes.ts`: `resolveWorkoutType(t, {id?, label?})`, `catalogFor(t)` (builds a catalog from legacy `workoutTypes` deterministically: default labels → fixed ids, others → id derived from a stable hash of the label so reads before the first save are consistent), `displayWorkoutLabel(t, log)`. Unit tests only, no behaviour change.
- **Phase 2 – server write path.** `update-activity-targets` accepts labels (as today) and merges with the existing catalog by label match (case/space-insensitive) to keep ids; new labels get new ids; deduplicates (fixes P1). `patch-day-metrics`, `trainee-self-update`, MCP `log_metrics` store `workoutTypeId` next to the label. Writes both `activity_targets` column and `__profile_meta` copy as today.
- **Phase 3 – readers.** Trainee chip selection, coach displays, alert text, export, MCP `get_body_overview` (returns `workout_types` as labels exactly as now, plus an additive `workout_type_ids`; agents keep sending labels).
- **Phase 4 – optional cleanup.** Only after weeks of production data: decide whether to ever backfill ids on read-modify-write (lazy, on the next legitimate write of a day). Never a bulk job.

Each phase is a separate commit and deployable alone; Phases 1–2 are invisible to users.

## 5. Bug and risk register (what to verify, with the concrete failure)

| # | Risk | Failure scenario | Mitigation / test |
|---|---|---|---|
| R1 | **Full-save path comparison.** `revertDisallowedTraineeLogChanges` skips a day only if `JSON.stringify(stored) === JSON.stringify(day)`. If the server stores `workoutTypeId` and the client (which does not know it) sends the day back without it, every workout day looks "changed". | The id is dropped on the next full save, or closed-day reverts misfire. | Strip server-owned fields (`workoutTypeId`) from both sides before comparing, and re-attach the stored id when the label is unchanged. Test: full save with an unchanged day keeps the id. |
| R2 | **Merge drops the id.** `mergeLogsPreservingPendingAi` / `traineeSanitize` rebuild `workoutLog` by whitelist (`route.ts:2888`). | `workoutTypeId` silently lost on every write. | Add the field to every whitelist; test that round-trips through each write action. |
| R3 | **Two copies of activity targets** (column + `__profile_meta`). | Catalog updated in one place; loader prefers the embedded copy, so the UI shows stale labels/ids. | Single helper writes both; test both loader branches (embedded only, column only, both). |
| R4 | **Old client, new server.** Cached PWA bundle sends `workoutTypes: string[]` only, so a coach save from an old bundle would erase the catalog. | Ids regenerated, history detached. | Server merges by label against the stored catalog (Phase 2) and never trusts a client catalog. Test: label-only save keeps ids. |
| R5 | **Offline outbox replay.** A queued rename or log replays after the catalog changed. | Replay refers to a deleted label. | Existing rule: current value (or same id) is allowed; idempotency keys unchanged. Test replay after delete. |
| R6 | **Case/space variants.** "full body" vs "Full Body". | Two catalog entries, ambiguous resolution. | Dedupe case/space-insensitively on the server (P1). Test. |
| R7 | **MCP contract.** Agents send labels today. | Changing the input to ids breaks existing agent prompts and `llms.txt`. | Keep labels as the only required input; ids are output-only. Tool schema unchanged. |
| R8 | **Coach alert detector** compares `workoutType` strings. | A relabel looks like a "new workout completed" alert. | Compare `workoutTypeId ?? workoutType`; test that a pure rename produces no alert. |
| R9 | **Id collision / reuse.** | A deleted id reused by a new type reattaches old history to it. | Random ids (never derived from the label), never reused; the generator re-rolls on a collision inside the current catalog. Unit-test uniqueness. |
| R10 | **Hash-derived legacy ids** (Phase 1 `catalogFor`). | Derived id differs between server versions, so it is not stable. | Pin the hash function in a test with fixed vectors; persist ids on the first catalog save, derived ids only for reads before it. |
| R11 | **Defaults edge**: empty list means "use defaults" (`allowedWorkoutTypes`). | After the catalog exists, an empty catalog could be read as "no types allowed". | Keep the rule: empty catalog = defaults; test with `[]`, missing field and defaults. |
| R12 | **Size limits**: 15 items × (id + label). | Meta blob growth. | ~15 × 60 B, negligible; assert cap stays 15. |
| R13 | **Exports and documents** (`mealExport`, `llms.txt`, `design*/`). | Export prints an id. | Exports use `displayWorkoutLabel`; docs updated; design mockups remain old (out of scope, already known). |
| R14 | **Rollback.** | Bad deploy of Phase 2. | Fields are additive and ignored by old code, so reverting the commit loses nothing; no SQL to undo. |

## 6. Verification plan (before declaring it done)

1. Unit: resolver, catalog merge (rename, add, delete, duplicate case, empty, >15, old-client label-only save), id uniqueness, hash vectors.
2. Route integration (local-file store, as in `dataRoute.test.ts`): `update-activity-targets` → `patch-day-metrics` → rename → read back; full save with unchanged and changed days (R1, R2); label-only coach save (R4).
3. MCP: `log_metrics` with a label, after a rename, and with a removed type (history kept, new log rejected); `get_body_overview` output unchanged for existing fields.
4. Alert detector: rename produces no alert; real new workout still does (R8).
5. Architecture guard: the id generator and the default id map exist only in `workoutTypes.ts`.
6. `npm test`, `tsc`, `next build`.
7. **Not testable here** (must be stated at hand-off, as with prior work): real devices, real Supabase column/meta sync (R3 on the live DB), old cached PWA bundles (R4 is only simulated).

## 7. Out of scope

Bulk SQL backfill; per-type statistics UI; renaming the default labels; Android (no copy exists); `design/` and `design-new/` mockups.

## 8. Effort estimate

Phase 1: small. Phase 2: medium (most risk, R1–R4). Phase 3: small to medium. Each phase has its own tests; Phase 2 should not ship without the R1/R2/R3/R4 tests green.
