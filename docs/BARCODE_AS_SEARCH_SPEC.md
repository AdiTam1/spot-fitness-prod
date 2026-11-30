# Barcode-as-Search — Specification (DRAFT, awaiting owner approval)

Status: **core implemented** (this branch). Sections 1–2 record decisions made by the owner.
Implemented: D1–D7, GTIN normalization + checksum (P1), deterministic ordering (Q5 default), history recorded on selection (Q2), manual-only cross-check (Q1), 12 similar items (Q4), deprecated wrapper kept one release (Q3), scanner config wins (S1) and lens switch / torch / hint (S5).
Deferred (see `docs/GAPS.md` section L): P2, P3, P4, P5, P7, P8, P9, P12, P13, S3, S4 and the benchmark harness (S2).
Section 9 keeps the original proposal list for reference.

> **Correction to §11 (found while implementing):** `html5-qrcode` 2.3.8 already enables the native `BarcodeDetector` by default when the constructor gets no config (`getUseBarCodeDetectorIfSupported` returns `true`), alternating native and zxing-js per frame, despite the README calling it experimental. So the old scanner was *not* missing native detection on Android Chrome; the real handicaps were the all-format decoding, the small `qrbox`, the missing video constraints and the unmanaged lens choice.
UI strings quoted below are the intended Hebrew copy (the product is RTL).

---

## 1. Owner decisions (binding)

| # | Decision |
|---|----------|
| D1 | A barcode scan no longer adds a product directly. It **fills the search bar with the barcode** and the result is shown **as search results**. |
| D2 | This applies whether the lookup finds **one product, several products, or none**. A single match is still shown as a result list, never auto-added. |
| D3 | Results are split into two sections: **(a)** products whose barcode equals the query (exact), **(b)** a **"similar products"** section, built from the names of the exact matches plus semantic search. |
| D4 | **The search bar itself accepts barcodes** (typed, pasted, or injected by the scanner). Typing a barcode manually and scanning must behave identically. |
| D5 | Selecting a product opens the **same portion sheet used for every DB item**: product image, gram input, and the units/quantities found for that product (package, serving, 100 g, user units). No barcode-specific portion UI. |
| D6 | Overall behaviour = search. But there must be a **fast, obvious way back to the scanner** from the search UI. |
| D7 | The earlier-agreed fixes stand: deterministic ordering, reject OFF items with invalid macros as "complete" matches, accept only exact-barcode matches from Victory (details in §5.4). |

Supersedes the previous behaviour in `src/app/api/food/barcode/route.ts` (first-match-wins) and the auto-add handler in `AddMealDrawer.tsx` (`BarcodeScannerModal onProductFound`).

---

## 2. Current state (verified by reading code)

- `BarcodeScannerModal.tsx` decodes with `html5-qrcode`, calls `GET /api/food/barcode?code=`, shows a "found" stage, then `onProductFound` in `AddMealDrawer.tsx:8722` **appends the item to the meal with `units[0]`, quantity 1**, and records history immediately.
- `/api/food/barcode` returns **one** item: custom → local catalog → SQL (`.limit(1)` with no `ORDER BY`) → warm cache → OFF → Victory/Shufersal live. No comparison between sources.
- `/api/food/search` **already has a barcode path**: `isBarcodeQuery` (6+ digits, digits only), SQL RPC fast path (`barcode = q` or id patterns, score 150), `scoreMatch` gives 130 to exact `item.barcode`. But for barcode queries it **never goes live** (`supportsLiveSite` and the live branch both exclude `isBarcodeQuery`) and never uses semantic search (`canUseVectorSemantic` excludes it).
- The drawer already detects `^[0-9]{6,16}$` in the search box (`AddMealDrawer.tsx:1117`) and fires the DB search with a 40 ms debounce.
- The portion sheet (`selectedFood`, `AddMealDrawer.tsx` ~7947–8040) already renders image (`getFoodImageThumb`), per-100 g macros, units (`getCombinedUnitsForFood`), custom grams, and lazy enrichment via `/api/food/enrich`.
- DB: B-tree `idx_food_catalog_barcode` (schema.sql:272), trigram + tsvector indexes, HNSW on `embedding` (20261126). No unique constraint on `barcode` ⇒ duplicate barcodes across sources are possible and expected.
- Barcode RPC branch also matches `f.name_norm like '%<digits>%'` (migration 20261125, ~line 220). A leading-wildcard `LIKE` inside an `OR` may defeat the B-tree path. **Not verified with EXPLAIN** (no DB access in the authoring session) — see §8.

Consequence: most of the work is **extending the existing search path**, not building a new one.

---

## 3. Target behaviour

### 3.1 Flow
1. User types/pastes digits in the search bar **or** taps the scan button → scanner opens → on a valid decode the scanner closes and writes the code into the search bar.
2. The drawer switches to `sourceGroup = 'all'`, clears the brand filter, and runs the normal search.
3. Results render in two sections (§3.3). A header strip shows the code and a **"סרוק שוב"** button (§3.5).
4. Tapping a result opens the existing portion sheet (D5). Confirming adds to the meal exactly like any catalog item (`source: 'catalog'`, **not** `'barcode'`; see §6.3 for the history/`actionKind` handling).

### 3.2 What counts as a barcode query
- After stripping spaces, hyphens and RTL/LTR marks: **6–16 digits only**.
- Anything else is a normal text query. A name that happens to contain digits ("חלב 3%") is **not** a barcode query.
- Server and client must use the **same** normalization helper (new, in `src/lib/barcode.ts`, §5.1). Today the server requires `digits.length === raw.trim().length`, which rejects "729 0000 12345".

### 3.3 Result sections (barcode query)
**Section A — "נמצא לפי ברקוד" (exact matches)**
- Every item whose normalized barcode equals the query (all sources: custom, local, SQL rows, live).
- Header shows the count. If count > 1: inline note "נמצאו N מוצרים עם אותו ברקוד — הערכים עשויים להיות שונים".
- Each card: image thumb, name, brand, per-100 g macros, source label, badge "התאמה מדויקת".
- Order: see §5.5.
- Never collapsed into one when macros differ. Items with identical normalized name **and** identical kcal may be merged (existing `makeFoodDedupeKey` behaviour); the merged card keeps the union of units and records the extra sources.

**Section B — "מוצרים דומים" (similar)**
- Built from Section A (§5.6). Excludes every Section-A id. Max 12 items (open question Q4).
- Not shown when Section A is empty (nothing to be similar *to*); the empty state (§3.4) is shown instead.

### 3.4 Empty / degraded states
| Situation | UI |
|-----------|----|
| 0 exact matches, live lookup still running | Skeleton in Section A + "מחפש במאגרים נוספים…" |
| 0 exact matches after live lookup | "לא נמצא מוצר עם הברקוד הזה" + buttons: **סרוק שוב**, **הוסף כמוצר חדש** (opens `CustomFoodModal` prefilled with the barcode), **חפש לפי שם** (clears the bar, keeps focus) |
| Exact match exists but macros incomplete (e.g. OFF with zeros) | Card shown with warning "חסרים ערכים תזונתיים"; selectable, portion sheet shows the warning and a "השלם כמוצר אישי" shortcut. Never persisted to the catalog. |
| Checksum-invalid code typed manually | Still searched (some in-store/internal codes are valid text), with a soft hint "ספרת הביקורת של הברקוד לא תקינה — ייתכן שנסרק לא נכון" |
| Offline | Local + cached results only; notice "אין חיבור — מוצגות תוצאות שמורות בלבד" |

### 3.5 Return to scanner (D6)
- **Persistent scan button inside the search bar** (right side in RTL) at all times — the existing `Barcode` button near `AddMealDrawer.tsx:5426` is kept and restyled as part of the bar.
- When the query is a barcode, a **header strip** above the results: `ברקוד 7290000123456 · [סרוק שוב] [✕ נקה]`.
- "סרוק שוב" reopens the scanner immediately (camera starts without an extra tap if permission is already granted) and replaces the query on the next valid decode.
- Closing the scanner without a decode returns to the previous query/state. In *standalone* entry (drawer opened from the home "ברקוד" shortcut, `barcodeStandaloneRef`) closing the scanner with no decode closes the drawer, as today.

---

## 4. Result data contract

`GET /api/food/search` is extended **additively** (old clients/PWA caches keep working):

```ts
// existing fields unchanged: items, availableBrands, mode, needsLiveFallback, ...
barcodeSearch?: {
  code: string;               // normalized digits
  checksumValid: boolean;
  exact: FoodCatalogItem[];   // Section A, already ordered
  similar: FoodCatalogItem[]; // Section B
  liveDone: boolean;          // false => client should auto-run mode=live (§5.3)
  conflict?: { fields: Array<'calories'|'protein'|'carbs'|'fat'>; maxSpreadPct: number }; // only if P2 approved
}
```
`items` remains `[...exact, ...similar]` so any client that ignores `barcodeSearch` still shows a sensible list. `FoodCatalogItem` is unchanged.

The client cache key (`buildSearchCacheKey`) needs no change for barcode queries; `SearchCachePayload` gains an optional `barcodeSearch`.

---

## 5. Implementation design (recommended approaches)

### 5.1 Shared helper `src/lib/barcode.ts` (new, pure, unit-tested)
- `normalizeBarcodeInput(raw): string | null` — strip non-digits, accept 6–16.
- `gtinCandidates(code): string[]` — returns the code plus equivalent forms: UPC-A (12) ↔ EAN-13 with leading `0`, GTIN-14 with padding, EAN-8 as-is. Lookup uses `barcode = ANY(candidates)` so a scanner reading UPC-A as EAN-13 still hits.
- `isValidGtinChecksum(code): boolean` for lengths 8/12/13/14.
- Used by: scanner (reject bad decodes), search route, SQL lookup, client search bar.

### 5.2 Server: one lookup core, reused
- Extract the body of `/api/food/barcode` into `src/lib/barcodeLookup.ts`: `lookupAllByBarcode(code, {live})` returning **all** matches, not one.
- DB layer: replace `findFoodByBarcodeSql` (`.limit(1)`) with `findFoodsByBarcodeSql(candidates)` returning every row where `barcode = ANY($1)` or the legacy id patterns (`shufersal-P_<code>`, `openfoodfacts-<code>`), `limit 20`. Respects iron rule 2 (filtered by `.in()`).
- Custom foods: all visible custom items with matching barcode (not just `.find`).
- Local catalog + warm cache: `.filter`, not `.find`.
- No use of `getServerDbState()` / `updateServerDbState()` (iron rule 1).

### 5.3 Two-phase protocol (reuse the existing one)
`/api/food/search` already has `mode=db` (instant) then `mode=live`. For barcode queries:
- **Phase 1 `mode=db`**: all DB/local/custom exact matches + similar (§5.6). `liveDone=false` and `needsLiveFallback=true` **only if exact is empty**.
- **Phase 2 `mode=live`** (client fires automatically when `needsLiveFallback`): OFF + Victory + Shufersal **in parallel** (`Promise.allSettled`, each with its existing timeout), results persisted via `persistCatalogItemsToDb` under `waitUntil`, merged into Section A.
- If exact ≥ 1, no automatic live call. A subtle link "בדוק גם במקורות נוספים" triggers `mode=live` manually (cross-check; open question Q1).
- Rate limiting: keep a dedicated limit for the live barcode phase (today 20/min per session in `/api/food/barcode`) via `consumeRoleRateLimit` so a scan loop cannot hammer OFF/retailers. DB phase uses the normal `food_search_db` bucket.
- Negative cache: keep `isBarcodeMissCached`, but see P5 — and **only mark a miss for checksum-valid codes**, otherwise a single camera misread poisons the cache for that string (and wastes an OFF call).

### 5.4 Source-specific fixes (D7)
- **Victory**: accept only `i.barcode === clean`. Drop the `victoryRes[0]` fallback in `lookupRetailerByBarcodeLive` (`israeliScrapers.ts:3951`), which can return an unrelated product and stamp the scanned barcode on it.
- **OFF**: if `status === 1` but any of the four macros is missing/invalid, return the item flagged `incomplete` (new optional field or a derived check client-side via `isValidMacroSet`) **and keep going to the retailers**. An incomplete OFF item must not block a complete Shufersal item. Never persist incomplete items.
- **No hidden auto-merge of values.** Different values stay different items.

### 5.5 Ordering of Section A (deterministic)
Sort key, in order: custom (user's own) → macros valid → has package unit (non-100 g) → has image → source trust rank (**proposed**: custom > local/MOH > Israeli retailer scrapers > OFF) → `pickCount` desc → `updatedAt` desc → `id` asc (final tiebreak, guarantees determinism).
The trust rank is a judgement call — see Q5.

### 5.6 Section B ("similar") algorithm
1. Seeds = top 3 items of Section A.
2. **Lexical**: build a query from each seed's normalized name with brand and size tokens removed (reuse `normalizeFoodSearchQuery`, `getDisplayBrandForFood`), run `searchSqlAndCachedCatalog`.
3. **Semantic** (only if `getSemanticSearchEnabledFast()`): prefer **nearest neighbours of the seed's stored embedding** (HNSW index exists) — no Gemini call, no per-request cost. Fall back to `getOrCreateQueryEmbeddingText(seedName)` only if the seed has no embedding, and then under the existing `food_search_embed` rate limit. *Whether a "neighbours by id" RPC exists was not verified; if not, it is a small new SQL function (new idempotent migration + entry in `HETZNER_INFRA_GUIDE.md` order list, per CLAUDE.md).*
4. Fuse with the existing RRF approach; drop everything in Section A; apply `areDietaryAttributesCompatible` so "ללא סוכר" is not suggested for a regular product and vice versa.
5. Cap at 12, then dedupe with `makeFoodDedupeKey`.
- Cost control: Section B is computed in Phase 1 but must never delay Section A — run in parallel and let A return first if B exceeds a latency budget (suggest 400 ms, then B arrives in a follow-up response or is omitted).

### 5.7 Client changes (`AddMealDrawer.tsx`, `BarcodeScannerModal.tsx`)
- `BarcodeScannerModal`: becomes **decode-only**. Props: `onDetected(code)`. Remove the lookup call and the "found" stage. Add checksum validation + duplicate-decode suppression (same code within ~1.5 s). Keep gallery-image decode. The manual-entry field is redundant (the search bar is the manual entry) and is removed.
- `AddMealDrawer`: `onDetected` → `setSearchQuery(code)`, reset `sourceGroup`/brand, close modal. Delete the `appendItemsSmart` auto-add path (`:8722–8754`).
- Search UI: render the two sections when `barcodeSearch` is present; header strip with "סרוק שוב"; empty states per §3.4. Selection goes through the unchanged `handleSelectCatalogFood`.
- Local instant results (`getInstantLocalFoods`) already boost exact barcode (140); keep, but they must not be shown as "similar".
- Accessibility/RTL: barcode digits rendered LTR (`dir="ltr"`, `unicode-bidi: isolate`) inside the RTL header.

### 5.8 Backward compatibility
- Keep `GET /api/food/barcode` for **one release** as a thin wrapper over `lookupAllByBarcode` returning the best single item (stale PWA/service-worker clients and the Capacitor shell may still call it). Mark deprecated in `docs/ARCHITECTURE.md`; remove after telemetry shows zero calls.

---

## 6. Behavioural details & edge cases

### 6.1 Duplicates and conflicts
- Same barcode, different values: all shown (D3). Order per §5.5.
- Same barcode, same name, same kcal, different source: merged card, units unioned (existing `mergeFoodMetadata`).
- Same name, different barcode (two pack sizes): separate items, both legitimate.

### 6.2 Scanner robustness
- Reject decodes with an invalid checksum silently (keep scanning) — prevents misreads from becoming searches.
- Ignore QR/other symbologies unless they decode to 6–16 digits.

### 6.3 History
- Today history (`recordUserFoodHistorySql`, `actionKind: 'barcode'`) is written **on lookup**, even if the user never adds the item. With multi-result search that would record products the user did not choose.
- **Proposed:** record `actionKind: 'barcode'` **when the user selects a result while the query is a barcode** (so the "scanned" icon in history still works), and nothing on the lookup itself. (Q2)

### 6.4 Privacy / security
- Barcode strings are sanitized with `sanitizeText` and validated numeric before any URL interpolation (SSRF guard retained for OFF URL).
- No user identifiers are sent to OFF/retailers; keep `SPOT_OFF_USER_AGENT` generic.
- Custom-food visibility rules unchanged (`resolveVisibleCustomCatalogForActor`).

---

## 7. Telemetry
Extend the existing `trackClientEvent('…','food_search_trace')` with: `kind: 'barcode'`, `entry: 'scan'|'typed'|'paste'`, `exactCount`, `similarCount`, `liveUsed`, `sourcesHit[]`, `dbMs`, `liveMs`, `checksumValid`, `picked: exact|similar|none`, `timeToPickMs`. Server side: `ctx.setAiUsage({diag})` with the same counts. These make the "not found" and "conflict" rates measurable (needed by P2, P4).

---

## 8. Test plan
- **Unit** (`src/lib/__tests__/barcode.test.ts`): normalization, candidates (UPC-A↔EAN-13), checksum, ordering comparator determinism (shuffled inputs ⇒ same order).
- **Route integration** (pattern from CLAUDE.md: `chdir` temp dir, clear `SUPABASE_*`, dynamic import, distinct `x-real-ip`): `/api/food/search?q=<barcode>` returns `barcodeSearch.exact` for local-catalog items; multiple local items with the same barcode all returned; invalid/short code behaves as text; live phase with mocked `fetch` for OFF (complete, incomplete, 404) and retailers; Victory non-exact result rejected; incomplete OFF does not block a complete retailer item.
- **Architecture guards**: `npm test` must stay green (no `getServerDbState`, no unfiltered `select('*')` on `trainees`).
- **SQL**: new migration (if the neighbours RPC or an `ANY(candidates)` path needs it) must be idempotent; **run `EXPLAIN (ANALYZE)` on the barcode RPC branch** to confirm the `OR name_norm LIKE '%…%'` does not force a seq scan, and if it does, remove that clause for pure-digit queries or gate it behind "no exact barcode hit".
- **Manual QA** (add to `docs/MANUAL_QA.md`): scan on Android (Capacitor WebView) and iOS Safari; scan → results → pick → portion sheet shows image + units; "סרוק שוב"; not-found → create custom with prefilled barcode; offline. Camera/barcode flows were **not** exercised in the prior CSP/Next upgrade verification (GAPS A9, D10), so treat them as unverified today.

---

## 9. Proposals (each needs explicit approve / reject)

Effort: S ≤ ½ day, M ≈ 1–2 days, L > 2 days. "Rec." = my recommendation.

### Correctness / efficiency
| ID | Proposal | Why | Effort | Rec. |
|----|----------|-----|--------|------|
| P1 | GTIN normalization (UPC-A↔EAN-13, leading zeros) + checksum validation in scanner and search | Without it the same physical product can miss, and a camera misread triggers a pointless OFF call and a poisoned negative-cache entry. Part of §5.1. | S | **Yes** |
| P5 | Persist barcode misses in the DB with a TTL instead of per-instance memory | Current negative cache is an in-memory `Map` per serverless instance, so it mostly doesn't work on Vercel. | S–M | Yes |
| P12 | Drop/guard the `name_norm LIKE '%digits%'` clause for pure-digit queries after EXPLAIN confirms it hurts | Possible seq scan on the largest table in the hot search path | S | Yes (after EXPLAIN) |

### Interface
| ID | Proposal | Why | Effort | Rec. |
|----|----------|-----|--------|------|
| P2 | "ערכים שונים בין מקורות" badge + side-by-side highlight of the differing macro when exact matches disagree by more than X% (default 15 %) | D3 deliberately shows conflicts; this tells the user *why* two identical-barcode rows differ | S | **Yes** |
| P3 | In Section B show the **delta vs the scanned product** per 100 g (e.g. "−42 קק״ל, +6g חלבון") | Turns "similar" into a swap-finder, which is the real coaching use case | S | Yes |
| P7 | "נסרקו לאחרונה" strip in the empty search state (from existing `user_food_history`, `action_kind='barcode'`) | Repeat purchases are the common case; data already exists | S | **Yes** |
| P8 | If exactly one exact match → auto-open the portion sheet (results stay behind it). Per-user toggle. | Saves a tap; **but it changes D2's literal reading**, so it is opt-in only | S | Only if you want it |

### New capabilities
| ID | Proposal | Why | Effort | Rec. |
|----|----------|-----|--------|------|
| P13 | Not-found fallback: "צלם את התווית התזונתית" → Gemini extracts macros/units → prefilled custom product with this barcode | Closes the biggest dead end (unknown product); Gemini photo analysis already exists in the app. Needs cost/rate-limit review. | M | **Yes** |
| P4 | Log unknown barcodes (`barcode`, count, last seen) + admin view "most-scanned not found"; admin can seed/scrape or approve a user-created product as global | Turns every miss into a data-quality backlog instead of a lost scan | M | Yes |
| P9 | "אותו יצרן" sub-section using GS1 prefix (first ~8 digits) | Cheap with the B-tree on barcode, but GS1 company-prefix length varies (7–10), so results are noisy | S | No (low value/noise) |
| P6 | Continuous scan mode: keep camera open, scan several items, add them as a batch | Useful for logging a whole shopping bag/meal; larger UX surface | L | Later |
| P10 | Faster decoding: use native `BarcodeDetector` where available, and on Android evaluate a native ML Kit scanner plugin for the Capacitor shell instead of `html5-qrcode` in a WebView; add torch toggle + haptic/beep feedback | `html5-qrcode` in WebViews is the usual weak point. **Capacitor 8 compatibility of the plugin is unverified** | M–L | Investigate |

### Open questions for you
- **Q1** When Section A already has ≥ 1 hit, should we *also* query OFF/retailers automatically to cross-check, or only on the manual "בדוק גם במקורות נוספים" link? (Recommended: manual only — saves latency, rate limit and external load.)
- **Q2** History: record on **selection** (recommended) instead of on lookup (§6.3)?
- **Q3** Keep `/api/food/barcode` for one release as a wrapper (recommended) or delete immediately?
- **Q4** Size of "similar": 12 (recommended) / 8 / 20?
- **Q5** Source trust order for sorting exact matches (§5.5): is *custom > local/MOH > Israeli retailers > OFF* right for you?

---

## 10. Delivery plan (after approval)
1. `src/lib/barcode.ts` + tests (P1).
2. Server: `lookupAllByBarcode`, DB multi-row lookup, source fixes (§5.4), search-route barcode branch (both phases), similar section, tests.
3. Client: scanner decode-only, search UI sections, header strip, empty states, history timing.
4. Deprecated wrapper for `/api/food/barcode`; docs updates (`ARCHITECTURE.md` route table, `MANUAL_QA.md`, `GAPS.md` entry for anything deferred, `HETZNER_INFRA_GUIDE.md` if a migration is added).
5. `npm test` green, then manual QA on device.

Each step is independently shippable; steps 1–2 are server-only and safe to merge before the UI change (old UI keeps working against the additive response).

---

## 11. Scanner research (web research + code review, 2026-11-30)

Goal: understand why detection is slow even when the barcode is readable, and how to improve it on iPhone and Android.
Evidence quality: vendor blogs (Dynamsoft, Scanbot, Scandit) are marketing and biased toward their SDKs; WebKit/Chromium bug trackers and MDN/caniuse are stronger. **No benchmark was found for our exact stack — every speed claim below must be measured on real devices before it is trusted.**

### 11.1 What our scanner does today (`BarcodeScannerModal.tsx`)
- `html5-qrcode` 2.3.8, `fps: 10`, `qrbox: 240×120`, `facingMode: environment` only.
- **No** `formatsToSupport` (decodes every symbology, including QR/2D), **no** `experimentalFeatures.useBarCodeDetectorIfSupported`, **no** `videoConstraints` (no resolution request, no continuous focus, no zoom/torch).
- Native `BarcodeDetector` is used **only for gallery files**, not for the live camera.
- Android app = Capacitor shell loading the live website (`capacitor.config` `server.url`); only `@capacitor/android`, `app`, `core`, `push-notifications` are installed — **no camera/scanner plugin**, and there is **no iOS native project**, so iPhone users are in Safari/PWA. Both platforms therefore run `getUserMedia` + a JavaScript decoder.
- CSP (`src/middleware.ts`): `script-src 'self' 'nonce-…'` with **no `'wasm-unsafe-eval'`**, `worker-src 'self' blob:`. A WASM decoder would be blocked in production until the CSP is changed and the `.wasm` is self-hosted.

### 11.2 Findings
1. **`html5-qrcode` is effectively unmaintained** (maintenance mode, no merged PRs, engine is the unmaintained zxing-js port) — Snyk "Inactive", project README. It is the weakest link and a dead end for improvements.
2. **Format restriction helps.** Docs: restricting `formatsToSupport` can improve performance. For groceries we need EAN-13, EAN-8, UPC-A, UPC-E (+ optionally Code-128/ITF). An old issue reports `formatsToSupport` being ignored in v2.1.12 — verify on 2.3.8.
3. **Native `BarcodeDetector`:** supported in Chrome for Android (since 83) and absent in Firefox; **not usable by default on iOS Safari** (flag-only on some versions, and a WebKit bug reports it stopped detecting on iOS 18). `html5-qrcode` can opt in via `useBarCodeDetectorIfSupported`, but its docs call this experimental. A library timing table exists in its `experimental.md` but its columns are unlabeled in the retrieved text.
4. **iOS needs a WASM decoder.** The common route is the `barcode-detector` package (ZXing-C++ WASM ponyfill; the `/polyfill` entry only installs when native is missing). It loads a `.wasm` at runtime (default from jsDelivr; `prepareZXingModule` lets you self-host). No iOS Safari benchmark found.
5. **Focus/zoom/torch exist only on Android Chrome.** `focusMode: 'continuous'`, `zoom`, `torch` via `applyConstraints` after `getCapabilities()` work on Chrome for Android, **not on iOS Safari** (one vendor says iOS exposes no focus constraints — unconfirmed by Apple/WebKit docs). Some Samsung/Android 10+ devices ignore `focusMode`; always feature-detect and swallow errors.
6. **Resolution trade-off.** Higher resolution is slower to decode; too low blurs the bars. Advice is `ideal` (not `exact`) constraints, around 1280×720 as a starting point; tune on devices. Old WebKit reports cap capture at 720p on iOS (2017, re-verify).
7. **Region of interest / `qrbox`.** A wide box (e.g. ~400×100, or computed from the video size) suits 1D codes. **My inference (not sourced):** an EAN-13 is 95 modules plus quiet zones; inside our 240-px-wide box that is only ~2 px per module, which is marginal for any decoder and forces the user to hold the product very close/steady. This alone could explain "readable but slow".
8. **Native beats WebView.** Scandit/Dynamsoft state native decoding is not subject to WebView/browser limits; Google's ML Kit code scanner (Android) is the usual route. `@capacitor-mlkit/barcode-scanning` has a Capacitor ≥ 8 release line (v8.x, unofficial/Capawesome). Android caveats: the Google Code Scanner module may be missing on some devices (must check availability and offer install), and the manifest/dependency setup must be verified against the current README. `@capgo/camera-preview` also lists ML Kit barcode scanning (untested option).
9. **iOS PWA camera permissions.** Home-screen web apps have long-standing re-prompt behaviour (WebKit bugs 215884, 280394); no confirmed fix found. Mitigation: avoid hash/route changes while the camera is open; keep one `MediaStream` alive for the whole drawer session instead of restarting it per scan.
10. **Decoder competes with the UI thread.** Our scanner lives inside a very large React drawer; JS decoding on the main thread at the same time as React renders is a plausible cause of lag (inference). WASM decoders can run in a Worker (CSP already allows `worker-src blob:`).

### 11.3 Recommended plan (needs approval — see P10 in §9)
| Step | Change | Platform | Risk |
|------|--------|----------|------|
| S1 | Config-only quick win in the current component: `formatsToSupport` = EAN-13/8, UPC-A/E; wide `qrbox` computed from video width; `videoConstraints` `ideal 1280×720` + `facingMode: environment`; apply `focusMode: continuous` where capability exists; `useBarCodeDetectorIfSupported: true` | Both (native path on Android Chrome only) | Low; measure before/after |
| S2 | Add a **benchmark harness** (dev-only page): time-to-first-valid-decode over a fixed set of 10 printed barcodes, on ≥ 2 iPhones and ≥ 3 Androids (incl. one Samsung, one low-end) | Both | None |
| S3 | Replace `html5-qrcode` with our own thin loop: `getUserMedia` → native `BarcodeDetector` if present, else `barcode-detector` WASM (self-hosted, CSP `'wasm-unsafe-eval'` added, ideally in a Worker); throttle with `requestVideoFrameCallback`/rAF; crop to a centre ROI; checksum-validate before accepting | Both | Medium (CSP change, WASM size) |
| S4 | Android shell only: `@capacitor-mlkit/barcode-scanning` (Google Code Scanner or live ML Kit view), web scanner remains the fallback; JS bridge `window.Capacitor.isNativePlatform()` decides | Android app | Medium; verify plugin works with Capacitor 8.6 and our remote-URL (`server.url`) setup |
| S5 | UX: scan-region overlay sized to the real ROI, "move closer / more light" hints after 3 s without a decode, torch button (Android), haptic + beep on success, tap-to-refocus where supported | Both | Low |

Recommended order: **S2 → S1 → S5 → S3 → S4**, deciding at each step on measured numbers whether the next step is still needed.

### 11.4 Sources
- html5-qrcode experimental features and format restriction: [experimental.md](https://www.github.com/mebjas/html5-qrcode/blob/master/experimental.md), [supported formats](https://scanapp.org/html5-qrcode-docs/docs/supported_code_formats), [formatsToSupport issue](https://github.com/mebjas/html5-qrcode/issues/345), [qrbox/config](https://scanapp.org/html5-qrcode-docs/docs/apis/interfaces/Html5QrcodeCameraScanConfig), [dynamic qrbox](https://scanapp.org/blog/2022/01/09/setting-dynamic-qr-box-size-in-html5-qrcode.html)
- Maintenance status: [Snyk](https://security.snyk.io/package/npm/html5-qrcode), [Scanbot comparison (vendor)](https://scanbot.io/blog/popular-open-source-javascript-barcode-scanners/)
- BarcodeDetector support: [caniuse](https://caniuse.com/wf-barcode), [MDN](https://developer.mozilla.org/docs/Web/API/Barcode_Detection_API), [WebKit bug 281848](https://bugs.webkit.org/show_bug.cgi?id=281848), [iOS WASM write-up](https://dev.to/ilhannegis/barcode-scanning-on-ios-the-missing-web-api-and-a-webassembly-solution-2in2), [barcode-detector package](https://npmjs.com/package/barcode-detector)
- Camera constraints: [Chrome ImageCapture/zoom/torch](https://developer.chrome.com/blog/imagecapture), [Dynamsoft focus control (vendor)](https://www.dynamsoft.com/codepool/camera-focus-control-on-web.html), [Samsung focus issue](https://forum.developer.samsung.com/t/camera-auto-focus-and-zoom-camera-not-working-in-the-web-application/27908)
- iOS: [Apple TN2325](https://developer.apple.com/library/content/technotes/tn2325/_index.html), [WebKit 215884](https://bugs.webkit.org/show_bug.cgi?id=215884), [WebKit 280394](https://lists.webkit.org/pipermail/webkit-unassigned/2024-September/1186699.html), [Apple forum thread](https://developer.apple.com/forums/thread/788518)
- Native/Capacitor: [@capacitor-mlkit/barcode-scanning](https://www.npmjs.com/package/@capacitor-mlkit/barcode-scanning), [Capawesome docs](https://capawesome.io/docs/sdks/capacitor/mlkit/barcode-scanning/), [Scandit WebView docs (vendor)](https://docs.scandit.com/sdks/web/webview/), [Dynamsoft browser scanning article (vendor)](https://www.dynamsoft.com/blog/insights/browser-barcode-scanning-challenges-best-practices/)

### 11.5 Camera selection/flip and mirrored/inverted/rotated codes (follow-up research)

Interpreted as two questions: (a) camera switching and **which lens** is opened, (b) mirrored / inverted / rotated barcodes. Evidence is mostly bug trackers and SDK docs; nothing here was measured on our devices.

**Camera / lens**
- Our scanner requests only `facingMode: 'environment'` and has **no camera switch control**.
- On multi-camera phones `facingMode: environment` can open the wrong rear lens: WebKit reports an iOS 16.4 beta regression selecting the ultra-wide ([253186](https://bugs.webkit.org/show_bug.cgi?id=253186); a related [252560](https://bugs.webkit.org/show_bug.cgi?id=252560) is marked fixed — fix details unconfirmed), and an iOS 18 thread describes Safari/WebView switching between back lenses mid-session ([Apple forum](https://developer.apple.com/forums/thread/776460)). On Android, developers report the default back camera sometimes cannot focus at close range ([Stack Overflow mirror](https://kiwix.lema.org/stackoverflow.com_en_all_2023-11/questions/59636464/how-to-select-proper-backfacing-camera-in-javascript)).
- Common workaround: after permission is granted, call `enumerateDevices()` and open a specific `deviceId`. Labels are empty before permission and are localized, so label matching ("back"/"rear") is fragile ([Anyline docs](https://documentation.anyline.com/web-sdk-component/latest/advanced-camera-api.html), [MDN](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/enumerateDevices)). Scanbot's typings describe picking the camera with the highest resolution as the "main" one ([Scanbot typings](https://app.unpkg.com/scanbot-web-sdk@9.0.0/files/@types/utils/browser-cameras.d.ts)).
- Android typically exposes several rear `videoinput` devices; an iOS 14-era report says Safari exposed only front + back ([WebKit 221752](https://bugs.webkit.org/show_bug.cgi?id=221752)) — unverified for current iOS.
- Recommendation: (1) keep rear-by-default; (2) add a "החלף מצלמה/עדשה" button that cycles the available rear devices and **remembers the choice** (localStorage, try/catch); (3) on Android prefer the device with the highest reported resolution, never the front camera; (4) never decode from the front camera (preview mirroring is a display concern — if we mirror the preview via CSS it must not touch the frames given to the decoder; [ZXing group](https://groups.google.com/g/zxing/c/v6tOLGOZKUg)).

**Mirrored codes**
- A ZXing maintainer notes ZXing does not spend CPU on reversed images and that a mirrored UPC-A "does not matter" while mirrored QR is invalid ([thread](https://groups.google.com/g/zxing/c/v6tOLGOZKUg)). I found no source for EAN-13 specifically. Mirroring is only a real issue if frames come from a mirrored front camera/preview — **a reason to not use the front camera, not a feature to build.**
- `html5-qrcode` has `disableFlip` (default `false`; when `true` mirrored QR codes are not scanned) ([API docs](https://classic.yarnpkg.com/en/package/html5-qrcode)). Since we only need 1D grocery codes, setting `disableFlip: true` plausibly removes wasted work — **unverified for 1D**, measure it (fits step S1).

**Inverted (light-on-dark) codes**
- Grocery EAN/UPC are dark-on-light; inversion mainly appears when a barcode is shown on a dark-mode phone screen or loyalty card. ZXing inversion is not part of the QR spec and some readers do not support it ([ZXing issue 1472](https://groups.google.com/g/zxing/c/AFnIleKG_Ts)). `html5-qrcode` PR #766 adds inverted scanning but I could not confirm it was merged.
- ZXing-C++/`zxing-wasm` expose `tryInvert`, `tryRotate`, `tryHarder` (all default `true`; `tryHarder` trades speed for accuracy) ([readerOptions v3.1.3](https://app.unpkg.com/zxing-wasm@3.1.3/files/dist/es/bindings/readerOptions.d.ts)). **My design inference:** a two-pass loop — fast pass with `tryHarder/tryInvert/tryRotate` off on the centre ROI, and only after ~1.5 s without a hit a thorough pass with them on — keeps the common case fast while still catching odd cases. Needs benchmarking.

**Rotation**
- The `html5-qrcode` live scan crops to `qrbox` (ours is a landscape 240×120): a barcode held vertically inside that box would not fit (my inference). Native `BarcodeDetector`/ZXing-C++ with `tryRotate` handle rotated codes. I found no source on the speed cost of rotate-and-retry in software.
- Not researched: glare/shrink-wrap/curved packaging, damaged codes.

**Plan additions (extend §11.3):**
- S1+: add `disableFlip: true`; log which camera/`deviceId` and resolution is actually opened (`track.getSettings()`), so we can see the wrong-lens case in telemetry.
- S5+: camera/lens switch button + remembered choice; optional 1×/2× zoom on Android where `getCapabilities().zoom` exists.
- S3+: two-pass decode (fast → thorough) with inversion/rotation only in the second pass.
