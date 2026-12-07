# Workflows — SPOT Fitness

Repeatable procedures. No secrets here; values live in Vercel / Coolify / GitHub Secrets / Codemagic.

## 1. Local development
1. Node 22, `npm ci`.
2. Create a local env file (gitignored, `.env.local`) with at least `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `AUTH_SECRET`, `GEMINI_API_KEY`, `CRON_SECRET`. Full list: ARCHITECTURE §11. Ask the owner for values; never commit them.
3. `npm run dev`, then `npm test` before committing.

## 2. Web deploy (Vercel)
- Pushing to `main` deploys automatically (production). `vercel.json` `ignoreCommand` skips the build for every other branch, so feature branches create no deployments (exit 0 = skip, exit 1 = build). Migrations are still run by hand in the Supabase SQL Editor BEFORE merging code that needs them. After changing any env var in Vercel: **Deployments → Redeploy with "Use existing Build Cache" unchecked**.
- Crons (`vercel.json`): `/api/cron/telemetry` 03:30 UTC, `/api/cron/scrapers` 04:00 UTC. Both require `Authorization: Bearer $CRON_SECRET`.
- Existing user devices pick up new web builds via `webVersionGuard` (`NEXT_PUBLIC_WEB_BUILD_ID`).

## 3. Database change
1. Add `supabase/migrations/YYYYMMDD_description.sql` — idempotent (`if not exists`, `create or replace`), RLS enabled on new tables, `revoke ... from public, anon, authenticated` + `grant ... to service_role` on new RPCs.
2. Apply on the Hetzner DB (Supabase Studio SQL Editor, or `docker exec -it <db-container> psql -U postgres -d postgres`). Container name is in `HETZNER_INFRA_GUIDE.md`.
3. If PostgREST must see it: `NOTIFY pgrst, 'reload schema';`.
4. Add the file to the ordered list in `HETZNER_INFRA_GUIDE.md` §5.
5. Run `npm test` (architecture guards).

## 4. Android release
- Version = tag. Tag `vMAJOR.MINOR.PATCH` → `versionCode = MAJOR*10000 + MINOR*100 + PATCH`.
- **GitHub Actions** (`.github/workflows/android-apk.yml`): tag `v*` or manual dispatch builds a signed APK from secrets `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD` and publishes a GitHub Release. Pushes to `main` touching android/capacitor files build an unsigned debug APK only.
- **Codemagic** (`codemagic.yaml`): `spot-android-release` on tag `v*` using keystore `spot_keystore`; `spot-android-debug` manually.
- After a release: upload/point the hosted APK via the admin APK panel (`/api/admin/apk-release`) and, if needed, set the release policy (min/blocked version → `AndroidForceUpdateGate`). Update `src/lib/hostedApkMeta.json` if the repo-hosted copy is used.
- Only native changes require a new APK (see ARCHITECTURE §1).

## 5. Catalog sync (scrapers / images / embeddings)
- Routine: Vercel cron (small batches). Full sync: Hetzner worker.
  ```bash
  docker build -f Dockerfile.worker -t spot-worker .
  # run with env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, R2_*, CLOUDFLARE_ACCOUNT_ID, GEMINI_API_KEY
  node scripts/catalog-sync-worker.mjs --direct [--source=fuder,tara] [--force] [--skip-images] [--skip-embeddings]
  ```
- HTTP mode (no DB creds on the runner): `--api-url=https://<site>` with `CRON_SECRET` env.
- Initial seeding: `node --use-system-ca scripts/seed-shufersal.mjs [--full]`.
- Scraper broke? Check the admin Scrapers panel (health: healthy/warning/broken), then `testSingleScraperSearch` in `scraperStore.ts`.

## 6. Media migration MinIO → R2
`node scripts/migrate-private-media-to-r2.mjs --dry-run` first; then without `--dry-run`. Keys are preserved so DB links keep working. Switch `MEDIA_PRIVATE_DRIVER` to `dual` then `r2` only after verification.

## 7. Backup / restore (self-hosted DB)
See `HETZNER_INFRA_GUIDE.md` §7 (`pg_dump -F c`, `docker cp`, `scp`). Hetzner daily snapshots are enabled at the server level.

## 8. UI work checklist
1. Find the screen in `docs/redesign/MAPPING.md` (status + owning component).
2. Open the matching `design/<Screen>.dc.html` (+ `Light`) via a local static server (`python3 -m http.server` in `design/`).
3. Verify at 390×844 in dark and light, RTL.
4. Update the row status in `MAPPING.md`.

## 9. Adding an API route
1. Wrap with `withTelemetryHandler(path, handler)`; set action name and actor.
2. POST/DELETE: `verifyCsrfOrigin` first. Then `authenticateActiveSession`.
3. Sanitize input; authorize coach↔trainee access explicitly.
4. Never use the full-table helpers listed in CLAUDE.md. Add the file to the guard list in `scripts/architecture-guards.test.mjs` if it is hot.
5. Add new env vars to ARCHITECTURE §11.

## 10. Running DB integration tests (real Postgres)
`src/lib/__tests__/dbFunctions.test.ts` exercises the SQL functions, leases, RLS/grants and telemetry rollup against a real Postgres. It is **skipped** unless `SPOT_TEST_DATABASE_URL` is set, and it refuses to run if the connected database name does not contain `test`.

```bash
# 1. A throwaway Postgres >= 14 with pg_trgm and pgvector installed (never point this at production)
# 2. Build the database: Supabase-like roles/grants + schema.sql + all migrations in order
PGHOST=localhost PGPORT=5432 PGUSER=postgres scripts/test-db/setup.sh spot_test
# 3. Run the tests
SPOT_TEST_DATABASE_URL="postgres://postgres@localhost:5432/spot_test" npm run test:unit
```
Notes: the semantic-search migration needs pgvector >= 0.7 (`halfvec`); on older versions `setup.sh` reports that migration (and the final statement of the 20261128 migration) as FAILED and everything else is still applied — semantic/hybrid search is then untested.

### Route handlers against the real DB (supabase-js -> PostgREST)
`src/lib/__tests__/supabaseIntegration.test.ts` runs the real route handlers through PostgREST, exactly as in production (CAS under concurrency, legacy password upgrade, persistent login limiter, anon-key access control, coach/admin scoping, session revocation). It is skipped unless `SPOT_TEST_SUPABASE_URL`, `SPOT_TEST_SERVICE_KEY` and `SPOT_TEST_ANON_KEY` are set, and only accepts loopback URLs.
```bash
# PostgREST >= 12 binary from https://github.com/PostgREST/postgrest/releases (verify what you download)
export PGHOST=localhost PGPORT=5432 PGUSER=postgres
eval "$(POSTGREST_BIN=/path/to/postgrest scripts/test-db/start-rest.sh spot_test | grep '^export')"
npm run test:unit
```
`start-rest.sh` prints the pid/log directory (`kill $(cat <dir>/pids)` to stop). `rest-proxy.mjs` only strips the `/rest/v1` prefix that supabase-js adds.

`src/lib/__tests__/agentTokensSupabase.test.ts` (same env vars) covers personal agent tokens on the real DB: the JSON-path light auth select, hash-only storage in `logs.__profile_meta`, app writes and concurrent MCP writes not wiping tokens, master switch, admin credential reset, revoke. On Ubuntu `apt-get install postgresql-16-pgvector` provides pgvector (Postgres runs as the `postgres` user, not root: `runuser -u postgres -- initdb ...`). With the DB env set, the full `npm test` ran 1004 tests, 0 skipped.

`src/lib/__tests__/workerIntegration.test.ts` (same env vars, same loopback guard) runs the catalog-worker code against that real database with Shufersal and Open Food Facts mocked: Shufersal probe/bailout/cooldown writing real checkpoint rows, a batch that keeps going while Shufersal is blocked, the bulk-dump import (rows, kJ->kcal, monitoring rows `openfoodfacts` + `openfoodfacts_dump`, skipped-item samples, leases, failure path) and the health evaluation read from the real rows. Notes for a local setup: PostgREST's `authenticator` role must be allowed to connect (e.g. a `local all authenticator trust` line in `pg_hba.conf` when you use the unix socket), and `halfvec` needs pgvector >= 0.7 (build it from source if your distro ships 0.6).

## Moving private meal photos from MinIO to R2 (one-off, off Vercel)
`/api/media/view` answers with a 307 redirect to a presigned R2 URL only when the object already exists in the private R2 bucket (`MEDIA_PRIVATE_DRIVER` unset/`dual`/`r2`). Older photos that exist only in MinIO are streamed through the Vercel function on first view (counted as Fast Origin Transfer, slower) and mirrored to R2 afterwards. `scripts/migrate-private-media-to-r2.mjs` copies them ahead of time. It is idempotent, copy-only (never deletes, never touches the database) and is included in `Dockerfile.worker`.

Env (the Coolify worker app already has them): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, optional `R2_PRIVATE_BUCKET` (default `fitness-private-media`, must match the name Vercel uses). The R2 API token needs Object Read & Write on the PRIVATE bucket (a token scoped to the catalog bucket only will be rejected by the preflight).

On the Hetzner host (the filter finds the running worker container, no name lookup needed):
```bash
C=$(docker ps -q -f name=<coolify-app-uuid-prefix> | head -1)
docker exec "$C" node scripts/migrate-private-media-to-r2.mjs --dry-run   # 1) check the plan
docker exec "$C" node scripts/migrate-private-media-to-r2.mjs             # 2) copy
```
A dry run does not download files, so the real run may copy slightly fewer objects. If the SSH session drops, run it again (idempotent). For a long run: `docker exec -d "$C" sh -c 'node scripts/migrate-private-media-to-r2.mjs > /tmp/migrate.log 2>&1'` and follow with `docker exec "$C" tail -f /tmp/migrate.log`.

Verify: open a meal photo in the app, DevTools -> Network: `/api/media/view?path=...` must answer `307` with a `Location` on `*.r2.cloudflarestorage.com`. A `200` with image bytes means the Vercel env is missing R2 vars or `MEDIA_PRIVATE_DRIVER=minio`. Objects that do not match the expected path pattern, are not images or are > 3.5 MB are skipped and listed under `invalidSamples`; they keep being served through the app.

## 11. Meal export, HTML report and AI prompts (coach + admin)

Code: `src/lib/mealExport.ts` (pure: types, date/chunk logic, suspicion flags, size cap), `mealExportServer.ts` (+ two thin routes), `mealExportHtml.ts` and `exportPrompts.ts` (browser-side generators), `mealExportClient.ts` (chunked fetch), UI `CoachMealExportModal.tsx` (button "ייצוא נתונים / פרומפט AI" next to the WhatsApp report) and `AdminMealsExportSection.tsx` (tab "ייצוא ארוחות" in the admin monitoring panel). Local script: `scripts/export-meals.mjs`.

### What each user gets
- **Coach** (`GET /api/export/trainee-meals`, coach of that trainee or admin): one trainee, any range up to 186 days (the browser makes one request per ≤31-day chunk, sequentially). Output: JSON, a standalone Hebrew RTL HTML report (built in the browser, inline CSS, no images, no external requests, `@media print`), and prompt templates. The HTML file is the shareable "report": the coach sends it to the trainee as a file (WhatsApp/email) or prints it to PDF. **Nothing is stored server-side**, so there is no R2 storage/egress cost; persisting a copy so the trainee could open it in the app would cost ~10-60 KB per report in R2 (negligible) but would need a new table/key scheme, a trainee-facing screen and a retention rule — not built (product decision, see GAPS M1).
- **Admin** (`GET /api/admin/meals-export`, admin only): one trainee per request, up to 40 trainees per export (client loops), AI "saved by AI" vs final items, suspicion flags, optional persisted raw trace (`trace=1`). **Anonymized by default** (HMAC pseudonym `T-xxxxxxxx` keyed by `AUTH_SECRET`; no name/email/phone/notes/coach feedback); identifiers need `anonymize=0` and an explicit checkbox.

### Which timestamp is which (verified in code)
| Export field | Source | Meaning / caveat |
|---|---|---|
| `userTime` | `LoggedMealEntry.mealTime` | HH:MM the user picked. Backfilled meals carry whatever the user chose. |
| `firstEventAt` | oldest `history[].timestamp` | When the app first recorded an event for the meal. History is capped at 45 events per meal, so for heavily edited meals this is not the creation time. Absent for meals without history. |
| `lastUpdatedAt` | `LoggedMealEntry.updatedAt` | Last save (includes coach edits). |
| item `itemTime` | `LoggedFoodItem.itemTime` | Optional per-item time. |
No field is guaranteed to be the eating time. Every export (JSON `timeDisclaimer`, HTML banner, UI, every prompt) says so in Hebrew. Only kcal/protein/carbs/fat exist per item: there are **no micronutrient fields** (stated in `fieldNotes`).

### What AI data is persisted (checked)
- `history[]` of each meal keeps, per AI event, `itemsSnapshot` (items as saved after grounding) and `aiDetail` (mode, prompt, engine, error). That survives for every meal (max 45 events) → exported as `ai.savedByAi` vs final items (`editedAfterAi`).
- The **raw model output** exists only in `ai_trace_conversations` (FIFO: ~250 history + 100 crashed, pinned rows kept) → `trace=1` returns `parsedItems`, `rawResponseSummary`, prompt, error for the traces that still exist. Older meals have no raw output. `ai_usage_events` has no meal content.

### Suspicion flags (admin, `computeMealSuspicionFlags`)
`NO_ITEMS`, `ZERO_KCAL`, `ABSURD_KCAL_MEAL` (>2500), `KCAL_MACRO_MISMATCH` / `ITEM_KCAL_MACRO_MISMATCH` (|kcal − (4P+4C+9F)| > max(60, 20%)), `ABSURD_GRAMS` (>1500 g), `ZERO_GRAMS`, `KCAL_DENSITY_HIGH` (>9.5 kcal/g), `NEGATIVE_VALUE`, `ITEM_MISSING_NAME`, `AI_ITEMS_EDITED`, `AI_FAILED`. Thresholds: `SUSPICION_THRESHOLDS`. They are heuristics (alcohol, fibre and sugar alcohols break 4/4/9 legitimately) — a filter, not a verdict.

### Fast Origin Transfer (FOT) design and estimate
Rules followed: only compact JSON crosses the Vercel boundary; HTML and prompts are generated in the browser; one trainee and ≤31 days per request; 413 above 1.5 MB (raw) per response; 429 above 40 (coach) / 120 (admin) requests per minute per user (in-memory limiter, like the other routes); `Cache-Control: no-store`; no images (only `photoCount`), no `photoStore`, no embeddings; raw AI blobs only with `trace=1`; routes use `getSingleTraineeOutcomeFromServer` (`.eq('id')`), never `getServerDbState()`. Telemetry audit stores counts only (days, anonymized flag), never content. The dashboard's 14-day roster window is **not** reused: it has no `history`, so it cannot provide honest timestamps (the cost of fetching is below).

Measured with `buildMealExportChunk` on a synthetic trainee (5 meals/day × 3 Hebrew-named items, 31 days):
| Case | Raw JSON | gzip (synthetic, repetitive) | Conservative estimate* |
|---|---|---|---|
| Coach, per trainee-day | ~4.0 KB | ~0.12 KB | ~1.0 KB |
| Coach, 31 days (1 chunk) | 123 KB | 3.8 KB | ~30 KB |
| Admin with AI snapshots, per trainee-day | ~8.3 KB | ~0.20 KB | ~2.1 KB |
| Admin, 31 days | 259 KB | 6.0 KB | ~65 KB |
\* raw ÷ 4, because real data repeats less than the synthetic sample. Real values should be confirmed in the Vercel usage page after first use. `trace=1` adds the raw AI summary (≤4 KB/trace + parsed items) per meal that still has a trace.
Typical uses: coach exports one trainee for a month → ~30 KB, plus HTML/prompt generated locally (0 KB). Admin exports 10 trainees × 30 days → ~0.65 MB conservative (~60 KB if compression behaves as in the sample). Even 10 such exports a day would be ≤ 7 MB against ~105 MB/day of headroom. Worst case per request is bounded by the 1.5 MB cap before compression.

### UI vs script (when to use which)
| Use | Tool |
|---|---|
| A coach wants a report/prompt for one trainee | UI (modal). |
| Admin spot check: a few trainees, ≤ ~2 weeks | UI tab "ייצוא ארוחות". |
| Admin analysis of many trainees / months / everyone, repeated runs | **Script** (0 FOT, no 413/429 limits, no browser memory). |
```bash
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... EXPORT_PSEUDONYM_KEY=<any long random string, keep it> \
  npx tsx scripts/export-meals.mjs --from=2026-11-01 --to=2026-11-30 --all [--flagged-only] [--trace] [--identified] [--out=meals.json]
```
The script reuses `src/lib/mealExport.ts` (same JSON, same flags, anonymized by default), reads explicit columns with `.in('id', ≤5)` batches (never `select('*')`), and never selects password/token columns. Run it on your own machine; the file contains health data — do not commit it and do not paste identified data into external AI tools.

### Privacy for external AI prompts
Prompt generation (coach and admin) fetches an **anonymized** export by default; the coach must tick an explicit box to include name/email/phone, and a warning states that the data goes to a third party and that free text (e.g. what the trainee typed) may still identify them. The JSON/HTML report for the trainee is identified by design (it is their own data). Prompt text is generated client-side; compact embedding is ~4× smaller than JSON (`toCompactText`); the UI shows a token estimate and falls back to a downloadable JSON when embedding is off.
