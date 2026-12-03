# Spec: AI grounding follow-ups (GAPS S2, S4, S5)

Context: `docs/ARCHITECTURE.md` §6 "Catalog trust rules". Language: code/docs English, UI strings Hebrew.

## S4 — Rank personal products by relevance before sending them to the model
**Problem.** `analyze-meal/route.ts` sends `priorityCustomCatalog.slice(0, 35)` (list order) to Gemini in two prompts (main analysis, adjust-meal). A trainee with more than 35 personal products never shows the relevant one to the model.
**Behaviour.**
- New pure `rankCustomFoodsForPrompt(catalog, text, max = 35)` in `src/lib/aiPromptReferences.ts`.
- Score per product = number of text tokens that match a product-name token (same Hebrew prefix/plural rules as grounding, via exported `tokenOverlap`). Products with overlap > 0 first (more overlap first, list order as tie-break), then the rest in the original order, cut to `max`.
- No text (photo only) => original order, unchanged behaviour.
- Text used: main analysis = trainee text; adjust = adjustment prompt + names of base items.
**Acceptance.** 80 products, relevant one at index 60 + text naming it => it is within the 35 sent; no text => identical to old output; never more than `max`; no product duplicated or lost among the first `max` ranked.

## S2 — Make the grounding thresholds measurable and tunable
**Problem.** The thresholds in `decideCatalogAcceptance` (agree band 0.8–1.25, 15 kcal, corroboration 15 %/10 kcal) are unvalidated and hard-coded.
**Behaviour.**
- Thresholds become a typed `GroundingThresholds` object with the current values as defaults; optional override through env `AI_GROUNDING_THRESHOLDS` (JSON, each field validated and clamped; invalid => defaults). New env var => ARCHITECTURE §11.
- `decideCatalogAcceptance(params, thresholds?)` takes the thresholds.
- Decision records already hold the model value and the catalog value (final value if replaced, `rejectedCatalog` if refused). `summarizeGroundingDecisions` adds a **ratio histogram** (catalog kcal / model kcal, 10 buckets from <0.5 to >2) and `simulateThresholds(perTrace, {agreeMin, agreeMax, agreeAbsKcal})` returning, for the candidate band: how many catalog-vs-model decisions would be accepted by agreement, how many would need corroboration/be refused, and the difference against the current band.
- `GET /api/admin/ai-grounding-stats` accepts optional `agreeMin`, `agreeMax`, `agreeAbs` query params and returns `simulation` next to `stats`.
- Limit (documented in the response): corroboration cannot be re-simulated from stored decisions (the other rows are not stored), so the simulation covers the agreement band only.
**Acceptance.** Defaults reproduce current behaviour (existing tests unchanged); env override changes decisions; simulation on a hand-made set returns the expected counts; invalid env JSON falls back to defaults.

## S5 — Admin review of refused catalog rows, with block
**Problem.** Refused rows (`needsReview`) are only in trace JSON / the stats endpoint; there is no way to act on a bad catalog row.
**Behaviour.**
- Migration `20261204_grounding_row_blocks.sql` (idempotent): table `catalog_grounding_blocks(catalog_id text primary key, name text, reason text, blocked_by text, blocked_at timestamptz)`, RLS on, revoked from anon/authenticated. Listed in `HETZNER_INFRA_GUIDE.md`.
- `src/lib/catalogGroundingBlocks.ts`: `getBlockedCatalogIds()` (60 s in-memory cache, fails open to an empty set), `listBlocks()`, `blockCatalogRow()`, `unblockCatalogRow()`. Without the table (or without Supabase) block actions answer `setupRequired`.
- Grounding: rows whose id is blocked are never candidates (also not as corroboration) and are not offered as prompt references. Decision record gets `blockedCatalogSkipped`.
- Route `GET/POST /api/admin/ai-grounding-review` (admin only, CSRF on POST, no polling): GET returns the worst refused rows (from the stats aggregation) merged with `blocked` state, plus the list of current blocks; POST `{ catalogId, action: 'block' | 'unblock', name?, reason? }`.
- UI: tab "שורות קטלוג שנדחו" in `AdminMonitoringPanel` (`AdminGroundingReviewSection`): per row name, id, source, model kcal vs catalog kcal, times refused, button "חסום שורה"; a second list of blocked rows with "בטל חסימה". Loads on open / refresh only.
**Acceptance.** Blocking an id removes it from grounding candidates on the next request after the cache TTL; routes are in the access-control matrix (admin only); unit tests for the store fallbacks, the grounding skip and the route validation.

## Out of scope
Persisting integrity at ingest (S1); macro-level corroboration (S6); changing the thresholds' values before real traces are available.
