# Workflows — SPOT Fitness

Repeatable procedures. No secrets here; values live in Vercel / Coolify / GitHub Secrets / Codemagic.

## 1. Local development
1. Node 22, `npm ci`.
2. Create a local env file (gitignored, `.env.local`) with at least `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `AUTH_SECRET`, `GEMINI_API_KEY`, `CRON_SECRET`. Full list: ARCHITECTURE §11. Ask the owner for values; never commit them.
3. `npm run dev`, then `npm test` before committing.

## 2. Web deploy (Vercel)
- Pushing to the production branch deploys automatically. After changing any env var in Vercel: **Deployments → Redeploy with "Use existing Build Cache" unchecked**.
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
