# Gaps, bugs and risks

Found during the first full documentation scan (Nov 2026). Nothing here was fixed — this is a backlog. Severity: **H** high, **M** medium, **L** low. Status: `open` unless noted. Add new findings at the bottom of the right section; mark fixed items instead of deleting them.

Not scanned by design: `.gitignore`d files, `*.bat`, `.env.example`, `android/app/google-services.json`, binary assets (APK/PNG), `package-lock.json`, and the contents of `design/*.dc.html` (listed only). Large source files were reviewed at structure level only.

## A. Security

| # | Sev | Finding | Where | Suggested fix |
|---|---|---|---|---|
| A1 | H | **FIXED on branch: `getServerSecret` now requires `AUTH_SECRET` in production (throws), dev-only fallback otherwise.** **Hardcoded fallback HMAC secret** `spot-fitness-server-hmac-secret-key-2026-dev-only` used if `AUTH_SECRET`, `GEMINI_API_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are all unset. Anyone reading the repo can forge session cookies in that case. | `src/lib/serverAuth.ts` `getServerSecret` | Throw in production when `AUTH_SECRET` is missing; remove the literal. |
| A2 | H | **FIXED on branch: only `AUTH_SECRET` is used; no key reuse.** Session secret falls back to `GEMINI_API_KEY` / service-role key. Rotating those keys silently logs everyone out, and one key serves two purposes. | same | Require a dedicated `AUTH_SECRET`. |
| A3 | H | **FIXED on branch: scrypt with per-password random salt; legacy hashes verified and upgraded on successful login (`upgradeLegacyPasswordOnLogin`).** **Weak password hashing**: single HMAC-SHA256 with a constant salt in source (`spot-nutrition-os-salt-v1`); no per-user salt, no work factor. A DB leak makes offline cracking fast. | `serverAuth.hashPassword` | Migrate to scrypt/argon2id with per-user salt; rehash on successful login. |
| A4 | H | **MITIGATED on branch: plaintext values still verify (to avoid lockout) but are upgraded to scrypt on first login. Remove the plaintext branch once no plaintext rows remain (check with `select count(*) from trainees where password !~ '^(scrypt\$|[0-9a-f]{64}$)'`, same for coaches).** `verifyPassword` accepts **plaintext** stored passwords (legacy path) — if a value isn't a 64-char hex it's compared as plain text. Schema comment says `password text`. | `serverAuth.verifyPassword` | Audit `coaches`/`trainees.password` for non-hash values, force rehash, remove the plaintext branch. |
| A5 | H | **FIXED on branch: defaults apply only when `NODE_ENV !== production`; production with missing vars disables that credential.** **Insecure bootstrap defaults**: `COACH_PASSWORD` defaults to `123456`, `COACH_EMAIL` to `coach@spot.co.il`, `COACH_INVITE_CODE` to `SPOT2026` when env vars are unset. | `src/lib/serverStore.ts` (~lines 178–184, 257–263) | Fail closed in production; verify the production values are overridden (owner question). |
| A6 | H | **FIXED on branch; requires migration `20261129_lock_down_rls.sql` to be applied manually after confirming `SUPABASE_SERVICE_ROLE_KEY` is set in Vercel and the worker. Server no longer falls back to the anon key in production.** **RLS is effectively off**: `schema.sql` creates `for all using (true) with check (true)` policies on `coaches`, `trainees`, `trainee_groups`, `nutrition_templates`. Combined with the server falling back to `SUPABASE_ANON_KEY` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` (`src/lib/supabase.ts` ~L98), anyone holding the anon key (it is public by design on the self-hosted Kong endpoint) could read/write all tables including password hashes. | `supabase/schema.sql` §8, `src/lib/supabase.ts` | Drop the permissive policies (service role bypasses RLS anyway); remove the anon fallback for server access; verify live policies in the DB (the repo may not match production). |
| A7 | M | **FIXED on branch** (`consumeAuthAttemptLimits`: persistent per-IP 60/h,300/d and per-account 20/h,60/d via `consume_api_rate_limits`; trusted client IP via `getClientIp`; in-memory 12/min kept as first layer; fails open if the DB limiter is unavailable). Not exercised against a real DB locally. Original finding: Login rate limit is **per-process memory** (`checkRateLimit`) keyed on the first `x-forwarded-for` value. On serverless it resets per instance and the header is client-spoofable unless the platform overwrites it. | `serverAuth.ts`, `api/auth/session/route.ts` | Use the persistent `consume_api_rate_limits` RPC for login too; key on the platform-trusted client IP. |
| A8 | M | Session cookie payload carries the full user object and is only invalidated via `session_version` checks; steps-sync token lives 30 days and is not individually revocable except by bumping `sv`. | `serverAuth.ts` | Document/accept, or shorten TTL. |
| A9 | M | **FIXED on branch**: nonce-based CSP (no `unsafe-inline`/`unsafe-eval` for scripts in production); `connect-src` now derived from env (Supabase, R2). `style-src` still allows `unsafe-inline` (Mantine/framer-motion inline styles). Verified in headless Chromium on a production build against a real Postgres: enforcement confirmed (a fetch to an unlisted host and an injected inline script are both blocked and reported), 0 violations on login, all admin sections and account creation; camera/microphone capture, MediaRecorder -> blob audio, blob images/workers and service-worker registration work under the CSP; camera/barcode, voice recording and image upload flows were NOT exercised. Original finding: CSP allows `'unsafe-inline'` and `'unsafe-eval'` for scripts, and `connect-src` only lists `*.supabase.co/.in` (the DB host is now `fitness-db.spot-base.com`; R2 host not listed). Either the CSP is not protecting much or some client calls are not covered. | `src/middleware.ts` | Verify which origins the browser actually calls; tighten; use nonces if feasible. |
| A10 | M | `android:allowBackup="true"` and `REQUEST_INSTALL_PACKAGES` permission in the manifest. Backup can export app data; install-packages is a Play Store policy risk. | `android/app/src/main/AndroidManifest.xml` | Set `allowBackup=false` (or rules); confirm the self-update flow needs the permission. |
| A11 | M | `middleware.ts` filters `union select`, `<script`, `..` in URLs — a heuristic that gives false confidence and can block legitimate queries (e.g. food search text containing "..."). | `src/middleware.ts` | Keep only if intended; real protection must be parameterized queries/validation. |
| A12 | L | `sanitizeText` strips `<` `>` and `javascript:` — lossy and not a substitute for output encoding. | `serverAuth.ts` | Fine for hygiene; ensure React escaping everywhere (no `dangerouslySetInnerHTML`; not verified). |
| A13 | L | `android/app/google-services.json` is tracked in git (contains Firebase API keys; not strictly secret, but should be restricted by package/SHA in Google Cloud). | repo | Confirm key restrictions in Firebase/GCP console. |
| A14 | L | `HETZNER_INFRA_GUIDE.md` publishes the server IPv4/IPv6, SSH user (`root`), Docker container names and Coolify project path. No secrets, but useful recon if the repo is ever public. | `HETZNER_INFRA_GUIDE.md` | Keep repo private, or move infra detail out of git. Disable root SSH login if possible. |

## B. Repository hygiene

| # | Sev | Finding | Suggested fix |
|---|---|---|---|
| B1 | M | **PARTIALLY FIXED on branch** (four root copies removed, `/*.apk` ignored; `public/downloads/spot-fitness-release.apk` remains until the hosting source is decided). **Five APK binaries (~6.8 MB each, ~34 MB) are committed**: `spot-fitness-release.apk`, `(1)`, `(2)`, `(3)` in the repo root plus `public/downloads/spot-fitness-release.apk`. `.gitignore` does not exclude `*.apk`. Bloats clones and every deploy. | Delete root copies; ignore `*.apk`; serve APKs from R2/Storage/GitHub Releases. Note that `next.config.mjs` and `hostedApkMeta.json` reference `public/downloads/spot-fitness-release.apk` — decide on one hosting source first. |
| B2 | L | `.vscode/settings.json` points to an ArcGIS Python interpreter on a Windows user path — unrelated to this project. | Delete the file or ignore `.vscode/`. |
| B3 | L | `android/gradlew.bat` is the only tracked `.bat` file visible in git (user-created `.bat` files with secrets, if any, are untracked/ignored or absent from this checkout). | Confirm that no secret-bearing `.bat` is tracked (owner question). `.gitignore` has no `*.bat` rule. |
| B4 | L | `design-new/` (8 HTML files) vs `design/` (~110 files): unclear which is current; `design/README.md` is a tool-generated export note, not project docs. | Decide the source of truth; document or delete. |
| B5 | L | Repo root contains `logo.jpg` (30 KB) used by nothing found in code. | Verify and remove if unused. |
| B6 | L | `.gitignore` has no rule for `*.apk` or `*.dump` (DB backups from the Hetzner guide), nor `*.bat`. | Add `*.apk`, `*.dump`. |

## C. Documentation drift

| # | Sev | Finding | Where |
|---|---|---|---|
| C1 | M | `DEPLOYMENT_GUIDE.md` describes the **old** setup (Supabase Cloud, 3 env vars `NEXT_PUBLIC_SUPABASE_*` + `GEMINI_API_KEY`, free tier, `/schema.sql` only). The app now needs ~40 env vars, self-hosted Supabase, R2, Hetzner worker. Contains `file:///c:/Users/adit/...` absolute local links. | `DEPLOYMENT_GUIDE.md` |
| C2 | M | `HETZNER_INFRA_GUIDE.md` §5 lists 7 migrations; the repo has 9 — `20261128_catalog_images_and_sync.sql` and `20261128_hardening_and_cas.sql` are missing from the order list. It also states media lives in MinIO only, while the code now supports R2 (`MEDIA_PRIVATE_DRIVER`). Contains `file:///c:/Users/adit/...` links. | `HETZNER_INFRA_GUIDE.md` |
| C3 | M | `docs/redesign/MAPPING.md` references `docs/redesign/TODO-ai-correction.md`, which does not exist. The AI "correct" action is UI-only (no backend). | `docs/redesign/` |
| C4 | L | `docs/redesign/README.md` says "this branch / main" for screenshots without naming branches. | `docs/redesign/README.md` |
| C5 | L | `vercel.json` comment in code says "Vercel Hobby" crons; the scrapers cron does heavy work within a 60 s limit while the real sync runs in the Hetzner worker — roles of the two paths are not documented anywhere except `scripts/catalog-sync-worker.mjs`. | now covered in ARCHITECTURE §7 |
| C6 | L | No document describes how the Hetzner worker is scheduled (Coolify scheduled task? cron?). | Ask owner (see questions). |

## D. Tooling and quality

| # | Sev | Finding | Suggested fix |
|---|---|---|---|
| D1 | M | `npm run lint` runs `next lint` but there is **no ESLint config**; it will prompt interactively / do nothing useful. | Add ESLint config or remove the script. |
| D2 | M | **FIXED on branch**: `npm test` runs the guards (19) plus 191 unit/integration tests via `tsx` (`test:guards` / `test:unit`). Integration tests call the real route handlers in-process against the local-file store (no Supabase): auth/login/register/logout and brute-force limiter, fail-closed production bootstrap, an access-control matrix over all 25 protected route/method pairs (anonymous / trainee / admin, cron secret), `/api/data` tenant isolation, write/read round trip, clamping and idempotent replay. Still NOT covered: Supabase-specific code paths (`supabase.ts`, CAS under real concurrency, the persistent DB limiter, legacy-hash upgrade-on-login), the AI routes' Gemini logic, push, media signing against R2, scrapers, and all React components. Not run in CI (see D3). | Add DB-backed integration tests (e.g. a disposable Postgres) and component tests. |
| D3 | M | **No CI for the web app**: workflows only build the Android APK. No type-check (`tsc --noEmit`), no tests, no build on PRs. | Add a GitHub Actions workflow: `npm ci`, `tsc --noEmit`, `npm test`, `next build`. |
| D4 | L | **PARTLY DONE**: `tsc --noEmit` and `next build` pass locally (after the security changes). The three TS unit-test files are still not run. | Add a TS test runner. |
| D10 | M | **FIXED on branch**: upgraded to Next 15.5.29 + React 19 + Mantine 7.17.8 (+ `@types/react` 19). Only code changes needed: `layout.tsx` uses `await headers()`; `serverComponentsExternalPackages` moved to top-level `serverExternalPackages`. Verified: `tsc`, guard tests, production build, headless Chromium (login, admin sections, trainee onboarding) with 0 CSP/console errors. NOT verified: camera/barcode, voice recording, image upload, push, PWA/Android WebView, and visual regressions of every screen. Next 15 is no longer a pinned-to-EOL line, but 15.x also gets updates only until a later major; re-run `npm audit` periodically. |
| D5 | L | The architecture guard test is string/regex based on source text (comments stripped). Renames or refactors can silently bypass it. | Acceptable; keep guard list updated (see WORKFLOWS §9). |
| D6 | L | Giant files hurt maintainability: `supabase.ts` ~4.2K lines, `api/data/route.ts` ~4.8K, `analyze-meal/route.ts` ~3.1K, `israeliScrapers.ts` ~3K, plus very large components. | Split by domain over time; not urgent. |
| D7 | L | `src/app/page.tsx` starts with a UTF-8 BOM (`﻿'use client'`). Harmless in most toolchains but inconsistent. | Strip BOM. |
| D8 | L | `Dockerfile.worker` runs `npm ci` (dev deps included) and compiles at build; it copies `src` but the worker at runtime also depends on `sharp` native binaries and env. Image has no HEALTHCHECK or non-root user. | Add `USER node`; document required env. |
| D9 | L | `.github/workflows/android-apk.yml` triggers on `main` pushes, but the working branch convention for this repo is unknown (owner question). | Confirm default branch name. |

## E. Product / behavior risks (unverified, need owner input)

| # | Sev | Finding |
|---|---|---|
| E1 | M | `geminiClient.ts` lists model IDs such as `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`. These could not be verified from the repo; an invalid ID just falls through the chain (costing latency) rather than failing loudly. Add a startup/admin check that lists available models. |
| E2 | M | AI daily limits per role (`roleRateLimit.ts`: trainee 35 analyses/day etc.) and Gemini free-tier quotas are independent; if free-tier quota is lower than the sum of users × limits, users hit 429 regardless of local limits. |
| E3 | L | Scrapers target third-party sites (Shufersal, Victory, Fuder, ...). ToS/robots compliance and breakage risk are not documented; user-agent in `scrapers/helpers.ts` is a custom string while `seed-shufersal.mjs` uses a Chrome UA. |
| E4 | L | `/api/data` GET windowed logs to 14 days — older history must be fetched on demand; behavior for coaches viewing older dates was not verified. |

## F. Scan limitations
- Did not execute the app, `tsc`, `next build`, or the unit tests in `src/lib/__tests__`.
- UI components (`src/components/**`) and most of `supabase.ts` / `data/route.ts` / `analyze-meal/route.ts` were not read line by line, so logic bugs there are not covered by this list.
- Android Kotlin sources were inspected only at file-header level.

## G. Found by new tests
- `verifySessionToken` returned `undefined` (not `null`) for a validly signed token of another kind (steps-sync) that has no `user`. Not exploitable (falsy), but fixed on branch to return `null`; covered by `serverAuth.test.ts`.
- `aiGroundingAndTrace.test.ts` (existing) and `next build` create a `.data/` directory in the repo root as a side effect of importing server modules in local-file mode (gitignored, harmless, but untidy).

## H. DB integration tests (added with `dbFunctions.test.ts`)
- Verified against a real Postgres 16: persistent limiter is atomic (40 parallel calls, limit 10 -> exactly 10 allowed), scraper leases are exclusive under a 20-way race, `upsert_food_catalog_batch` skip/update/dedupe/clamp behaviour, AI trace pruning (cap 100, pinned traces survive, FIFO), telemetry rollup + prune (idempotent), and that `20261129_lock_down_rls.sql` really denies `anon`/`authenticated` on `coaches`, `trainees`, `trainee_groups`, `nutrition_templates` while `service_role` keeps access.
- Also verified through PostgREST with the real route handlers (`supabaseIntegration.test.ts`, 26 tests): anon-key holders get 401/403 on `trainees`/`coaches`/`trainee_groups`/`nutrition_templates` and on privileged RPCs; legacy HMAC and plaintext passwords are upgraded to scrypt in the DB on login (and the upgrade is compare-and-swap); the persistent limiter blocks the 21st attempt per account even from rotating IPs; 15 concurrent day patches and 4 concurrent same-day field patches lose no data; DB-persisted idempotency keys ignore replays; a coach only sees/edits their own trainees and cannot use admin actions; pausing a trainee or force-logout revokes live sessions immediately; changing a coach password revokes that coach's sessions.
- NOT covered: `halfvec`/semantic search (pgvector 0.6 in the test environment; production needs >= 0.7), Supabase Storage, the AI/push/media-signing routes' external calls.
- The DB tests are skipped in `npm test` by default (no database); they are not run in CI.

## I. Found while writing DB/route tests
| # | Sev | Finding | Where |
|---|---|---|---|
| I1 | M | **FIXED on branch**: no shared default password any more. `coach-create-trainee` and `admin-create-coach` generate a random 12-character temporary password server-side when none is given (`generateTemporaryPassword`), return it once as `temporaryPassword`, and the dashboard shows it in a one-time modal with a copy button; the form no longer pre-fills `123456`. Explicitly chosen passwords still work. Minimum length for any password that is chosen or changed (self-registration, coach/admin-created accounts, credential changes, coach onboarding) is now 8 characters, defined once in `src/lib/passwordPolicy.ts` and shown in the registration form; login does not apply it, so existing accounts with shorter passwords keep working until changed. Verified in the real UI against Postgres (modal shown, login with the shown password works, `123456` is rejected). | `src/components/CoachDashboardView.tsx`, `src/app/api/data/route.ts` |
| I2 | L | The `admin-*` / `coach-*` actions validate the role before the payload, so malformed bodies from a coach return 403 (good) — but `coach-delete-trainee` takes `deleteTraineeId` while the sibling actions take `traineeId`; an inconsistent contract that is easy to get wrong (a wrong field silently yields 400). | `api/data/route.ts` |

Suggested fix for I1: generate a random temporary password server-side (shown once to the coach), require a minimum length, and reject empty passwords instead of falling back.

## J. Merge notes (main -> development branch)
- `main` gained its own unit-test runner (`scripts/run-unit-tests.mjs`: tsc -> `build-test/` -> `node --test`, alias via `scripts/unit-test-alias.cjs`). The merged `npm run test:unit` uses `tsx` instead (it runs every test, including the route-handler/DB integration tests that use dynamic `import()` with computed paths). The old runner is kept as `npm run test:unit:compiled`, but it **cannot run** the route integration tests (e.g. `apiAccessControl.test.ts`) — do not use it as the only gate.
- Main's work (Open Food Facts bulk dump import, Shufersal sync, scraper diagnostics, nightly worker health card) was merged without conflicts except `package.json` scripts; its 4 new test files pass under `tsx` (242 unit tests total, 291 with the real-Postgres suites enabled).

## K. Found while verifying Next 15 / React 19 in a real browser (worker health work)
| # | Sev | Finding | Where |
|---|---|---|---|
| K1 | L | `next dev` logs one React 19 hydration error on every page, including the logged-out screen: Mantine's `<ColorSchemeScript nonce=...>` is rendered with the CSP nonce on the server but the browser hides the nonce value from the DOM (`nonce=""`), so React sees a mismatch. Dev only; the production build is clean (0 console errors, 0 page errors). Cosmetic, but it hides real hydration problems in dev. Suggested: render the nonce only on the server or add `suppressHydrationWarning` for that script. | `src/app/layout.tsx`, `src/middleware.ts` |
| K2 | L | The admin scrapers report (including checkpoints, so the worker-health card) is cached in server memory for 5 minutes per instance (`MEMORY_CACHE_TTL_MS`), so the card can lag up to 5 minutes; on Vercel each instance has its own copy. Fine for nightly/monthly jobs; do not rely on it for live progress of the bulk import. | `scraperStore.ts` |
