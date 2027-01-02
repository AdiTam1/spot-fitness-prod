# Manual QA checklist (real devices) — run before merging to `main` / releasing

What automation already covers (headless Chromium + real Postgres): login/registration, role scoping, session revocation, CSP enforcement (unlisted hosts and injected inline scripts are blocked), camera/microphone capture permission, MediaRecorder -> blob playback, blob images/workers, service-worker registration, account creation with a one-time temporary password. See `docs/GAPS.md` sections D and H.

What it **cannot** cover is below. Check each on the target devices; note the result and device/OS.

## 0. Before testing (deploy order)
1. `SUPABASE_SERVICE_ROLE_KEY`, `AUTH_SECRET`, `CRON_SECRET` are set in Vercel (production), plus `COACH_EMAIL`, `COACH_PASSWORD`, `COACH_INVITE_CODE`. The app now fails closed without `AUTH_SECRET`.
2. Deploy the branch. Confirm login works for admin, one coach, one trainee (existing users with old password hashes are upgraded on this first login).
3. Only then apply `supabase/migrations/20261129_lock_down_rls.sql` (it removes direct anon access to the sensitive tables). Re-test login and a data save right after.
4. Confirm pgvector >= 0.7 on the server (`select extversion from pg_extension where extname='vector'`).

## 1. Photo capture and upload (highest risk after the CSP change)
- [ ] Android app (WebView): take a meal photo -> upload completes -> AI analysis starts -> photo visible in the meal card and after app restart.
- [ ] iPhone PWA (Safari): same flow, including HEIC photos from the camera roll.
- [ ] If uploads fail with a network error but the API returned a signed URL: check CORS on the R2 bucket allows `PUT` from the production origin, and that the browser console shows no CSP `connect-src` violation for the R2 host.
- [ ] Coach opens a trainee's meal photo (`/api/media/view`) — image loads; a trainee cannot open another trainee's photo URL.

## 2. Camera barcode scanner
- [ ] Scan button (in the search bar) opens the scanner and the camera starts on its own; a real EAN-13 closes the scanner and the code appears in the search bar with an "exact match" section (and a "similar products" section when semantic search is on).
- [ ] The result header shows the code with "סרוק שוב" and "נקה"; "סרוק שוב" reopens the camera immediately.
- [ ] Selecting a result opens the normal portion sheet with the image, grams and the product's units.
- [ ] Selecting a result (opening the portion sheet) and closing it WITHOUT adding writes nothing: no new entry in the food history and no popularity increase. Adding it to the meal records exactly one history entry (kind "scanned" when reached through a barcode search).
- [ ] Unknown barcode: skeleton, then "לא נמצא מוצר עם הברקוד הזה" with scan again / add as personal product (prefilled barcode) / search by name.
- [ ] Unknown barcode that has same-manufacturer products (same first 9 digits) or Victory look-alikes: banner "המוצר שחיפשת לא קיים במערכת" followed by a "מוצרים דומים" list (closest barcode first, up to 24); with no neighbours at all the plain not-found state with its three actions. After the live check, names of the Victory look-alikes also seed a name-based (lexical + semantic) search whose results are appended after the barcode-close ones.
- [ ] Phones with several rear lenses (iPhone Pro, Samsung, Pixel): a "0.5× 1× 2×" toggle shows only the lenses the phone really exposes (by device label and/or the zoom capability); picking one switches the lens, 1× resets zoom, and the choice is remembered. If the phone's cameras cannot be told apart the buttons read "עדשה 1/2/3". The default lens can focus on a barcode at ~15 cm. Torch button appears on Android Chrome. Check `client_telemetry_events` event `barcode_scanner_lenses` (device labels + zoom range) after the first scans to see what each phone exposes.
- [ ] Time to first decode feels fast for a clearly readable EAN-13 on iPhone Safari/PWA and on Android WebView (telemetry event `barcode_scan` carries `timeToDecodeMs`, resolution and lens count).
- [ ] Type or paste `729 0000 066318` in the search bar: same result as scanning.
- [ ] Android: works inside the WebView (needs the CAMERA permission in the manifest — already declared).
- [ ] Deny the permission -> a readable error, app still usable.

## 3. Voice / text meal entry
- [ ] Record 5–10 s of Hebrew speech on Android Chrome/WebView and on iPhone Safari (iOS records `audio/mp4`, Android `audio/webm`): transcription/AI result appears.
- [ ] Stop/cancel mid-recording does not leave the mic indicator on.

## 4. Push notifications
- [ ] Android app: token registers (FCM), a coach "send push" arrives, tapping it opens the right screen.
- [ ] iPhone PWA (added to Home Screen): enable notifications, receive a Web Push, tap opens the app.
- [ ] Desktop browser: register, receive, unregister.
- [ ] AI-analysis-complete push is suppressed while the app is in the foreground (no duplicates).

## 5. Android-specific
- [ ] Steps: grant Health Connect / activity-recognition permissions, today's steps appear, background sync works after killing the app (the `steps-sync` token path).
- [ ] Forced-update gate: set a blocked version code in the admin panel -> an older APK shows the update screen; the download link works.
- [ ] App opens the live site (WebView) over HTTPS only; offline shows `offline.html` and recovers when back online.

## 6. Offline outbox
- [ ] Airplane mode: log a meal and water, kill and reopen the app, go online -> data syncs exactly once (no duplicates), including from two open tabs.

## 7. Accounts and security behaviour (UI)
- [ ] Coach/admin creates a trainee and a coach **without** typing a password: a one-time modal shows a 12-character temporary password with a working copy button; that login works; `123456` does not.
- [ ] Pause a trainee in the coach dashboard: the trainee's open app is signed out within the next sync, and login says the account is paused.
- [ ] 21+ wrong logins for one email within an hour show the "too many attempts" message and recover later.
- [ ] Coach A cannot see coach B's trainees (log in as two coaches).

## 8. Visual regression
- [ ] 390x844 dark and light, RTL: journal, add meal (all tabs), metrics, profile, coach dashboard, admin panels. Compare against `docs/redesign/MAPPING.md` statuses; nothing clipped under the notch/status bar after the React 19 / Mantine upgrade.
- [ ] Bottom sheets open/close with the back button on Android (`backGuard`), date picker and time wheel behave.

## 9. Admin operations
- [ ] APK upload/release panel, app-version policy, scraper panel (health check), monitoring panel and AI traces inspector load without errors.
- [ ] Vercel crons: `/api/cron/telemetry` and `/api/cron/scrapers` return 200 with the `CRON_SECRET` bearer in the deployment logs.
- [ ] Any food search (text or barcode): while the DB phase or the live/semantic expansion is still running, placeholder cards (pulsing, static with reduced motion) appear after the results already shown (3 with results, 6 when none yet) and disappear when the search finishes or is cancelled.

## AI product resolution (barcode and text) — NOT yet exercised against the real Gemini API
- [ ] Staging smoke test with a real key: scan an unknown Israeli barcode -> after the live check, skeleton cards and "AI מחפש את המוצר ברשת..." -> section "נמצא ע״י AI" with badge "AI" (sourced) or "השערת AI" (guess). Check `api_request_logs.ai_usage.diag` (`kind: ai_lookup_barcode`, `outcome`, `sourced`, `model`, `reason`) and that `reason` is empty on success.
- [ ] If the outcome is always `error`, read `diag.reason` (HTTP status per model): a 400 usually means the model does not accept the `google_search` tool -> adjust `BARCODE_AI_MODELS` in `src/lib/barcodeAi.ts`.
- [ ] The AI candidates show household units (כפית/כף/יחידה/חבילה) that make sense for the product; the portion sheet shows the AI note (+ source host for sourced).
- [ ] Add an AI product to a meal: `POST /api/food/ai-lookup` fires; as a coach/admin the product becomes a normal exact match (still badged) and appears in text search; as trainees it needs 3 different users.
- [ ] Text search with no results triggers the AI by itself; with results there is a "לא מצאת? חפש עם AI" button. A second identical search (any user) is answered from the cache without a model call.
- [ ] `BARCODE_AI_DISABLED=1` hides the whole AI step (status `disabled`).

## Barcode identities
- [ ] After applying `20261202_barcode_identities.sql` and running a scraper page / the OFF dump, `select count(*) from barcode_identities;` grows and contains products that have NO row in `food_catalog_items`.
- [ ] Search a barcode that is only in `barcode_identities`: the banner says "המוצר מזוהה: <name>, אבל אין לנו עבורו ערכים תזונתיים", similar products are by name, and the AI step searches by name + barcode (trace shows an "identity" step; "sourced" only when the page shows the barcode).
- [ ] An unknown barcode with no identity still says "המוצר שחיפשת לא קיים במאגר שלנו".
- [ ] `--dry-run` of the OFF dump leaves `barcode_identities` unchanged.

## Flagged AI products (invalid values)
- [ ] Apply `20261203_ai_product_review.sql`. Search a barcode whose AI answer has impossible values (e.g. 7290020398758): the AI section shows the product with the red badge "ערכים לא תקינים", the banner explains it waits for an admin, and tapping it does nothing (cannot be added).
- [ ] As admin: the tab "מוצרי AI לבדיקה" lists it with the values, the reason and the cited sources. "אשר כאמין" is disabled for impossible values; "ערוך" lets you correct name/brand/macros and "שמור כאמין" makes it a normal exact match for everyone (search the barcode as a trainee).
- [ ] "חסום" hides it from every user and the same barcode does not call the AI again.
- [ ] A trainee/coach cannot open the tab's API (`/api/admin/ai-review` -> 403).

## AI usage / cost monitoring (admin "עלויות AI" tab)
- [ ] After applying `20261201_ai_usage_events.sql`, use the app (meal analysis, a search that triggers semantic expansion, an unknown barcode): the tab shows calls, tokens, estimated cost by module / model / day / user, and the calls log lists each call with its detail (expand a row).
- [ ] Without the migration the tab says the table is missing and the data lives only in server memory.
- [ ] Compare one grounded call in the log (`webSearchQueries`, tokens) with the Google AI Studio / Cloud billing usage page to calibrate `src/lib/aiPricing.ts` (set `AI_PRICING_JSON` if the prices differ).
- [ ] An AI product lookup also appears in "מרכז AI" (mode: זיהוי מוצר לפי ברקוד/טקסט) with all steps, the prompt, attempts, searches, sources, raw answer and a decision per candidate; it has no "Sandbox Replay" button.

## Meal history versions
- [ ] Scan a meal with a photo, correct it with a second photo, change grams, reopen: both events show their own photo.
- [ ] Remove a photo, save, reload: it is not in the meal, and it is visible in the history version it belonged to.
- [ ] Go back to that version: food, time, photo and description are exactly as they were. Go back again to the later one: the photo is gone again.
- [ ] Roll back, then change only the description: all events are still there.
- [ ] An AI event and a manual edit made in the same minute show the same hour.
- [ ] Airplane mode → history tab: message and "נסה שוב"; back online it loads.
- [ ] Open a manual-only meal with the network panel open: no `mealHistory=1` request until the history tab.
- [ ] Change grams without saving, go back to a version, tap "בטל": the saved meal and the unsaved grams are both back.
