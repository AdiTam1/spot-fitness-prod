# Architecture — SPOT Fitness

> Generated from a code scan (Nov 2026). Very large files (`supabase.ts`, `data/route.ts`, `analyze-meal/route.ts`, `TraineeMobileView.tsx`, etc.) were scanned at structure/export level, not line by line. If this document contradicts the code, the code wins — update this document.

## 1. Overview

```
Android (Capacitor WebView) ─┐
PWA (browser / iPhone)      ─┼─► Vercel: Next.js 15 (UI + /api/*) ──► Self-hosted Supabase (Hetzner/Coolify)
                             │                │                        Kong → PostgREST → Postgres 17
                             │                ├──► Gemini API (AI)       + Storage (MinIO)
                             │                ├──► Cloudflare R2 (media)
                             │                └──► FCM / Web Push
Worker (Dockerfile.worker, Hetzner) ──► same DB + R2 (scrapers, catalog images, embeddings)
```

- The Android app is a **WebView loading the live site** (`capacitor.config.ts` → `server.url`, default `https://fitness.spot-base.com`). `capacitor-shell/` is only an offline shell. UI/server changes ship to everyone without a new APK; an APK is needed only for native changes (Kotlin, permissions, plugins).
- There is no client-side DB layer. All DB access goes through the API (server uses `SUPABASE_SERVICE_ROLE_KEY`; the anon-key fallback exists only outside production, and sensitive tables have no RLS policies).

## 2. Roles and permissions
- `trainee`, `coach`, `admin` (super admin, `isSuperAdmin` in `serverStore.ts`).
- A trainee belongs to a `primary_coach_id`, may be shared (`shared_coach_ids`) and grouped (`group_id`).
- New accounts start pending until a coach approves (`PendingApprovalView`). Statuses: `AccountStatus`.
- Coach registration uses `COACH_INVITE_CODE`. The bootstrap super-admin comes from `COACH_EMAIL`/`COACH_PASSWORD`; insecure dev defaults apply only when `NODE_ENV !== production` (in production a missing value disables that credential).

## 3. Auth and session (`src/lib/serverAuth.ts`, `liveAuth.ts`, `/api/auth/*`)
- Cookie `spot_session_token`: base64url JSON payload + HMAC-SHA256 signature, keyed by `AUTH_SECRET` (**required in production**; no fallback).
- Passwords: scrypt with per-password salt (`scrypt$N$r$p$salt$key`). Legacy HMAC/plaintext values still verify and are upgraded to scrypt on the next successful login. httpOnly, sameSite=lax, secure in production. TTL: 7 days coach/admin, 30 days trainee.
- `authenticateActiveSession` also checks **against the DB**: account status, `session_version` (session revocation); returns 503 (not 403) on transient DB failure.
- `verifyCsrfOrigin` (Sec-Fetch-Site + Origin/Host) on POST/DELETE.
- Dedicated `steps-sync` token (30 days) for background step sync from WorkManager — scoped to one trainee's steps only.
- Rate limiting: login/register use in-memory `checkRateLimit` (12/min/IP) plus persistent DB limits (`consumeAuthAttemptLimits`: per IP and per target account); client IP from `getClientIp` (platform headers first). Per-role limits in `roleRateLimit.ts` persisted in DB (`consume_api_rate_limits`) for AI/search.
- `middleware.ts`: blocks suspicious URL patterns, sets `x-spot-request-id`, `no-store` for API, and a **per-request nonce CSP** (`buildCsp`). The nonce is passed to the layout via the `x-nonce` request header, so `layout.tsx` is `force-dynamic` and `ColorSchemeScript` receives the nonce. Any new inline `<script>` must use that nonce; no `unsafe-inline`/`unsafe-eval` for scripts in production. If you add a new external origin the browser calls, add it to `connect-src`.

## 4. Data layer
- Schema: `supabase/schema.sql` (coaches, trainee_groups, nutrition_templates, trainees, food_catalog_items) + `supabase/migrations/*`.
- `trainees` keeps most state as JSONB (`logs`, `saved_meals`, `weight_history`, `pending_ai_jobs`, ...). `logs` = per-date diary.
- **Atomic updates**: `updateTraineeAtomic` (CAS on `updated_at`/`row_version`). Do not bypass.
- `src/lib/supabase.ts` (~4.2K lines) holds all SQL/RPC. `serverStore.ts` is the logical API on top (light loads, authorization, client sanitizers).
- Telemetry: `audit_activity_events`, `api_request_logs`, `client_telemetry_events`, `telemetry_daily_rollups`; daily rollup + prune via Cron (`rollup_and_prune_telemetry`).
- AI traces: `ai_trace_conversations` + `ai_trace_media` (cap 250 history / 100 crashed, `insert_ai_trace_with_prune`).
- Food search: RPC `search_food_catalog_hybrid` (trigram + tsvector + `halfvec(768)` vector with RRF). Embeddings are produced in `foodSemanticEngine.ts` (Gemini).

## 5. Client↔server sync (`src/app/page.tsx` + `/api/data`)
- `page.tsx` is the single client shell: auth → routing by role/status → `TraineeMobileView` / `CoachDashboardView` / `PendingApprovalView` / `AuthGateView`.
- Single-flight fetch, conditional `?since=` (stamp), 14-day log window, 60s coach polling (all enforced by tests).
- **Offline outbox** (`offlineOutbox.ts`): IndexedDB with localStorage fallback, cross-tab lock, actions `patch-day-metrics` / `upsert-meal-slot`, retry with backoff, dead-letter. The server enforces persistent idempotency (`hasTraineeDbIdempotencyKey`).
- Trainee updates are sent as deltas (`traineeSanitize.extractGranularTraineeMutation`) with rollback and a visible error on failure.
- **Walk/run sessions** (`cardioLog.sessions[]`, ≤6/day; `src/lib/cardio.ts`): the server derives `completed`/`mode`/`durationMinutes` from the sessions; a bare legacy `{completed,…}` payload from a stale client never wipes existing sessions (an explicit `sessions: []` is what clears a day). UI: `CardioLogCard`.
- **Steps chart** (`StepsHistoryChart`, week/month, marks days with documented walks): week view and any window inside the local 14-day logs cost zero requests. Older days come from `GET /api/steps/history?days≤92[&traineeId]` (trainee: own data only; coach: `canCoachAccessTrainee`; admin: any; 30 req/min; `private, max-age=30`), a positional-tuple projection of steps + cardio (~2–7 KB for 92 days, ~1.8 KB measured) fetched at most once per trainee per 5 min (`stepsHistoryClient.ts`) and only when `olderLogsInfo.hasOlderLogs`. This avoids `fullHistory=1` (every meal/photo) for a chart. Shared pure logic and wire format: `src/lib/stepsHistory.ts`.

## 6. AI pipeline
1. Client uploads images via `/api/media/sign-upload` (presigned PUT to R2/Storage; safe path per `SAFE_MEDIA_PATH_RE`, max 3.5 MB), or sends text/voice.
2. `/api/ai/analyze-meal` (~3.1K lines): takes a job (`PendingAiMealJob`) → per-role rate limit → Gemini via `geminiClient.callGeminiJson` (model chain, fallback, timeouts, cancellation) → **grounding** against the catalog (`aiFoodGrounding.ts`, incl. zero-calorie beverage/water guard) → atomic save to `pending_ai_jobs` / diary. Background work uses `waitUntil`.
3. Clarification questions (`AiClarificationQuestion`), personal context (`aiTraineeContext`, chips, serving tools), learned preferences.
4. `/api/ai/recommend-meal`: meal suggestions from remaining macros.
5. Every call is traced (`aiTracing.ts`) for review in `AdminAiTracesInspector` / `AdminAiForensicsPanel`.
- **Catalog trust rules (grounding, `aiFoodGrounding.ts` + `catalogIntegrity.ts`).** The catalog is not ground truth. (1) Non-custom rows whose own macros fail `assessMacroIntegrity` (range, sum of P+C+F > 115, energy far from 4/4/9; alcohol exempt upward) are never used to replace model values. (2) A match replaces the model's per-100 g only if it is a personal product, is within 0.8–1.25x (or 15 kcal) of the model's calories, has its brand named in the query, or is corroborated by a second row from an independent source (`source:sourceSiteId`) within 15 %. Otherwise the model's values are kept and the decision is recorded with `needsReview` + `rejectedCatalog`. When the first tier disagrees, the SQL tier is asked too so it can corroborate or offer an agreeing row. (3) `GET /api/admin/ai-grounding-stats` (admin) aggregates the stored `groundingDecisions` of the newest ≤250 traces (`aiGroundingStats.ts`): share replaced vs kept, delta buckets, refused/suspect rows. (3b) Thresholds live in `GroundingThresholds` (defaults 0.8–1.25 / 15 kcal / 15 % / 10 kcal), overridable with env `AI_GROUNDING_THRESHOLDS` (JSON, clamped); the stats endpoint returns `activeThresholds`, a catalog/model ratio histogram, and with `?agreeMin=&agreeMax=&agreeAbs=` a `simulation` of another agreement band. (3c) Admin tab "שורות קטלוג שנדחו" (`GET/POST /api/admin/ai-grounding-review`, table `catalog_grounding_blocks`, migration `20261204`): worst refused rows with "block from AI"; blocked ids are skipped by grounding and prompt references (60 s cache, fails open). Personal products sent to the model are ranked by word overlap with the meal text before the cut to 35 (`rankCustomFoodsForPrompt`). (3d) The text fallback parser lives in `src/lib/mealTextFallback.ts` (whole-word matching). Each grounding decision also records `modelConsistencyIssues` (model `macros` vs `per100g` x grams, or `per100g` breaking 4/4/9). `callGeminiJson` classifies errors by HTTP status first and retries malformed JSON once with the same config. (4) **Prompt references** (`aiPromptReferences.ts`, OFF unless `AI_PROMPT_REFERENCES=1`): for typed meal text only, up to 10 trusted catalog rows (integrity-checked, and curated or corroborated) are added to the prompt as optional background; photo-only requests get none.
- Key: `GEMINI_API_KEY` (`GOOGLE_*` variants also supported). Model names live in `geminiClient.ts` (`GEMINI_VISION_MODELS`, `GEMINI_TEXT_MODELS`) — see GAPS about verifying them.

## 7. Food catalog and scrapers
- Sources: `openfoodfacts` + 12 scrapers in `src/lib/scrapers/israeliScrapers.ts` (victory, nizat, tevabari, fuder, foodgroups, sugat, tara, berman, foodsdictionary, foodik, netogreen, moh_gov).
- `scraperStore.ts`: health checks, checkpoints with leases (`acquire/release_scraper_checkpoint_lease`) for resume and no double-runs, `upsert_food_catalog_batch`.
- Execution: (a) Vercel Cron daily `/api/cron/scrapers` (~60s budget, small step); (b) **Worker** on Hetzner (`scripts/catalog-sync-worker.mjs --direct` → `src/workers/catalogSyncEntry.ts`) — the main path for full sync; (c) `--api-url` HTTP loop against `/api/admin/scrapers` with `CRON_SECRET`.
- Images: `catalogImageSync.ts` downloads/converts to WebP (sharp) and uploads to public R2 (`fitness-media.spot-base.com`), with SSRF protection and magic-byte checks.
- Lookup: `/api/food/{search,barcode,custom,history,enrich}`; personal foods in `customFoods*.ts`.
- **Barcode = search.** A 6–16 digit query (typed, pasted or scanned) goes through `/api/food/search` and returns `barcodeSearch: { code, checksumValid, exact[], similar[], liveDone }` in addition to the flat `items`. `exact` = every product with that GTIN (custom + local + SQL + warm cache; `mode=live` adds Open Food Facts + Victory + Shufersal), ordered by `compareExactMatches` (`src/lib/barcodeLookup.ts`); `similar` = lexical + semantic neighbours of the exact matches' names. GTIN helpers (normalization, UPC-A/EAN-13 equivalence, checksum) are in `src/lib/barcode.ts`. The scanner (`BarcodeScannerModal`) is decode-only and writes the code into the search bar. **AI resolution** (`/api/food/ai-lookup?code=` or `?q=`, `src/lib/barcodeAi.ts`, `aiBarcodeStore.ts`, tables `ai_barcode_products` / `ai_barcode_lookups`): when no complete product exists for an unknown barcode (automatic after the DB/live phases) or a text search finds nothing (automatic) / the user taps "לא מצאת? חפש עם AI", a Gemini call with Google Search grounding returns up to 3 candidates (per 100 g + household units). Server-side checks: `sourced` needs a cited page confirmed by the grounding metadata (+ the barcode on the page for barcode lookups) else it is downgraded to `estimate`; values must be a valid macro set and obey kcal ≈ 4P+4C+9F. Results are cached for everyone (`no_data` 14 days, `error` 10 min), quota `ai_product_lookup` per role (trainee 8/min, 60/h, 200/day), one call per key in flight. They show as section 2 ("נמצא ע״י AI") with badge "AI" / "השערת AI" and are **not** in `food_catalog_items` until a coach/admin or 3 different users confirmed them (adding the product to a meal = confirmation, `POST /api/food/ai-lookup`); then they are exact matches and are copied into the catalog. `/api/food/barcode` is a **deprecated** single-item wrapper kept for stale PWA caches; remove it once telemetry shows no calls.

- **Barcode identities (`barcode_identities`, migration `20261202_barcode_identities.sql`, `src/lib/barcodeIdentities.ts`):** barcode (canonical 13/14 digits, checksum-valid) + product name (+ brand, package text, image/source URL, `sources[]`) kept even when we have **no nutrition values**. Writes: `SkippedSampleCollector.record()` queues an identity for the skip reasons `no_nutrition_block`, `not_per_100g`, `missing_macro_labels`, `invalid_macro_values`, `zero_calories_product` (this also covers every Open Food Facts dump rejection; ignored titles are not kept), and `lookupLiveBarcodeMatches` queues incomplete OFF/retailer hits. The queue is flushed in batches (200 or 2 s, and at the end of each scraper page / dump run) through ONE RPC `upsert_barcode_identities` (keeps the first name, fills empty fields, merges sources, skips rows touched in the last 12 h); a dry run of the dump writes nothing. Reads: when a GTIN-length barcode has no complete exact match, `/api/food/search` does one primary-key read and adds `barcodeSearch.identity` (one small object) and uses the name as a seed for "similar products" (similarKind `name`); `/api/food/ai-lookup` passes the name to the model, but the **barcode stays the signature**: the prompt tells the model to verify the page shows this barcode and to trust the barcode over the name, and `sourced` still requires `barcode_on_page`. One-time backfill: run the OFF dump import once (`node scripts/catalog-sync-worker.mjs --direct --off-dump`) after deploying the worker. No polling; no new payload except the identity object.

- **Meal export (coach/admin) + AI prompts:** `GET /api/export/trainee-meals` (coach of the trainee, or admin) and `GET /api/admin/meals-export` (admin only; AI saved-vs-final, suspicion flags, optional raw trace). Read-only, one trainee and ≤31 days per request, 1.5 MB cap (413), per-user rate limit (429), `no-store`, anonymized by default for admin. HTML report and prompts are generated in the browser (`mealExportHtml.ts`, `exportPrompts.ts`); shared pure logic in `mealExport.ts`; zero-FOT alternative `scripts/export-meals.mjs`. Details, timestamp semantics and FOT numbers: WORKFLOWS §11.
- **Flagged AI products (review by an admin):** a candidate whose numbers fail the plausibility checks (a macro > 100 g or kcal > 950 per 100 g, protein+carbs+fat > 115 g, energy far from 4/4/9) is no longer dropped: it is saved in `ai_barcode_products` with `review_status = 'flagged'` (migration `20261203_ai_product_review.sql`), always as an `estimate`. Users see it in the AI section with a red badge "ערכים לא תקינים" (`aiReview: 'flagged'`) and it **cannot be added** to a meal; user confirmations never make it trusted. Only candidates with a missing name, non-numeric / negative / all-zero values are still dropped. The admin tab "מוצרי AI לבדיקה" (`AdminAiReviewSection`, `GET/POST /api/admin/ai-review`, admin only, CSRF on POST) lists them (50 max, loaded on open, no polling) and offers: approve as trusted (refused when the values are physically impossible), edit name/brand/macros and save as trusted, or block (hidden from every user; the same lookup is not asked again). Approved/edited products become trusted exact matches (`confidence = sourced`, note "אומת ע״י מנהל") and are copied to the catalog.

## 8. Media
- Private (meal photos): bucket `meal-media`; driver chosen by `MEDIA_PRIVATE_DRIVER` = `minio` | `r2` | `dual`. Served through a signed proxy `/api/media/view?path=...` (the path is stored in the DB, so object keys are identical across drivers).
- Catalog: public R2. APK: bucket `app-releases` in Supabase Storage, or a file in `public/downloads`.
- `scripts/migrate-private-media-to-r2.mjs` — idempotent MinIO→R2 migration.

## 9. Push
- Web Push (VAPID): `webPushServer.ts` / `webPushClient.ts`, `public/sw.js` (push only, no caching).
- FCM for Android: `fcmServer.ts`, `capacitorPush.ts`, `google-services.json` (do not read).
- `pushDispatcher.ts`, `coachAlertEngine.ts` / `coachAlertDetector.ts` (real-time coach alerts), `traineeMealPushNotifier.ts` (coach changes to meals).
- Endpoints: `/api/push/{register,send,coach-alerts}`.

## 10. Android
- `app.spotfitness.mobile`, minSdk 26, target/compile 36, Java/Kotlin 21.
- Kotlin: `SpotStepsEngine` (Health Connect + Google Fit Local Recording + sensor), `SpotStepsSyncWorker` (WorkManager), `SpotHealthStepsPlugin` (JS bridge), `SpotPackageReplacedReceiver`.
- Version comes from `-PspotVersionCode/-PspotVersionName` (code = major*10000+minor*100+patch). Signing properties are passed by CI only.
- Version policy / forced update: `appVersionServer.ts`, `/api/app-version`, `AndroidForceUpdateGate`, `webVersionGuard.ts` (web build id via `NEXT_PUBLIC_WEB_BUILD_ID`).

## 11. Environment variables (names only — derived from `process.env.*` in code)
| Area | Variables |
|---|---|
| Supabase | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` |
| Auth | `AUTH_SECRET`, `COACH_EMAIL`, `COACH_PASSWORD`, `COACH_INVITE_CODE`, `CRON_SECRET`, `TELEMETRY_IP_SALT` |
| AI | `GEMINI_API_KEY` (alternatives: `GOOGLE_GENERATIVE_AI_API_KEY`, `GOOGLE_API_KEY`); `BARCODE_AI_DISABLED=1` switches the web-grounded product lookup off (kill switch); optional `BARCODE_AI_MODELS=model-a,model-b` sets the models tried (in order) for that lookup (default `gemini-3.6-flash,gemini-3.8-flash`; `gemini-2.5-flash` answers 404 and was removed); optional `BARCODE_AI_URL_CONTEXT=1` turns the Gemini `url_context` tool ON for that lookup (off by default: it made both models time out in production; it lets the model read the pages it found and reports which pages it really retrieved). Vercel env changes only apply to the next deployment; optional `AI_GROUNDING_THRESHOLDS` (JSON, see §6) tunes when a catalog match may replace the model's values; optional `AI_PROMPT_REFERENCES=1` adds trusted catalog reference values to the meal-analysis prompt for typed text (default off, see §6); optional `AI_PRICING_JSON` overrides the cost-estimate prices (see `src/lib/aiPricing.ts`) |
| R2 / media | `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_CATALOG_BUCKET`, `R2_PRIVATE_BUCKET`, `NEXT_PUBLIC_R2_PUBLIC_URL`, `MEDIA_PRIVATE_DRIVER` |
| Web Push | `VAPID_PUBLIC_KEY`, `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` |
| FCM | `FIREBASE_SERVICE_ACCOUNT_JSON` or (`FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`) |
| APK / versions | `ANDROID_APK_VERSION_CODE`, `ANDROID_APK_VERSION_NAME`, `ANDROID_APK_DOWNLOAD_URL`, `ANDROID_BLOCKED_UP_TO_VERSION_CODE` |
| URLs | `NEXT_PUBLIC_APP_URL`, `APP_BASE_URL`, `CAPACITOR_SERVER_URL`, `SPOT_API_URL`, `SPOT_WORKER_API_URL`, `COOLIFY_FQDN` |
| System | `NEXT_PUBLIC_WEB_BUILD_ID`, `NEXT_BUILD_ID`, `VERCEL_*`, `GITHUB_ACTIONS`, `NODE_ENV`, `HOSTNAME` |
| CI only | GitHub Secrets `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`; Codemagic keystore named `spot_keystore` |

## 12. Design
- `design/*.dc.html` are reference screens (dark + `Light`), `design/ds/spot-fitness/tokens.json` holds tokens. `docs/redesign/MAPPING.md` maps 55 screens → components with status (Done/Partial/Not restructured). Start there for any UI work.
- Mobile-first 390×844, RTL, dark and light themes. `src/components/ui/*` is the shared design system (Sheet, Chip, GlassButton, GlassDock, TimeWheel, ...). Selections are gray (not orange) per the color rules in the redesign docs.

## 13. AI usage and cost monitoring
- **Every call to a Gemini model is recorded** in `ai_usage_events` (migration `20261201_ai_usage_events.sql`) by `recordAiUsage` (`src/lib/aiUsageLog.ts`): module, kind (`generate` / `embed` / `grounded`), model, ok/error kind, latency, input / output / thinking / tool (web-search content) tokens, web-search queries, whether tokens are our estimate, per-call `detail` (HTTP status, finish reason, search queries, source domains, attempt index), and who triggered it. Hooks: `callGeminiJson` (meal analysis, recommendations, semantic query rewrite), the embedding calls in `foodSemanticEngine.ts`, and `callGeminiGrounded` (`barcodeAi.ts`). Attribution comes from an `AsyncLocalStorage` request context set by `withTelemetryHandler` (`aiUsageContext.ts`), so any new AI call is attributed to the request it runs in; pass `usageModule` / `module` for a readable name.
- **Admin dashboard:** tab "עלויות AI" in the monitoring panel -> `GET /api/admin/ai-usage?hours=&recent=&module=` (admin only): totals, by module / model / day / user, an estimated cost (`src/lib/aiPricing.ts`, before free allowances; `AI_PRICING_JSON` overrides), and a calls log with the per-call detail. Aggregation runs in PostgreSQL (`get_ai_usage_stats`). Rows older than 90 days are removed by `/api/cron/telemetry`.
- **Full forensic trace for product lookups:** each barcode/text AI lookup also writes an AI conversation trace (mode `barcode-ai` / `text-ai`, `src/lib/aiLookupTrace.ts`) with the prompt, every model attempt, the web searches and sources, the raw answer, and the keep / downgrade / drop decision (with reason) for every candidate. It appears in the "מרכז AI" inspector next to meal traces (shares its 250/100 FIFO queues).
- **Fast Origin Transfer discipline (Vercel Hobby, 10 GB/month) for these features:** the sectioned barcode client sends `sections=1` so each product is serialized once (`items` is empty; the flat list exists only for stale PWAs); barcode/AI answers never carry base64 photos (`stripInlineImages`; the client falls back to its own custom foods for the thumbnail); half-typed barcodes (not 8/12/13/14 digits) get only their exact matches (no similar/AI work); the AI lookup is one request per barcode/text (cached for everyone, in-flight de-duplicated) and nothing polls; the admin cost tab loads on open / range change only (30 calls log rows, per-call detail capped at 1.2 KB); the lookup trace list row carries a one-line prompt (the full prompt is only in the detail).

