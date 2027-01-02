# מדריך תשתית ותחזוקה — המעבר מ-Supabase Cloud ל-Hetzner + Coolify

> [!CAUTION]
> **בטיחות מידע:** קובץ זה שמור ב-Git של הפרויקט ולכן **אינו מכיל סיסמאות או מפתחות סודיים** (`SERVICE_ROLE_KEY`, `POSTGRES_PASSWORD`, סיסמת Studio וכו'). כל הערכים הסודיים נשמרים בצורה מאובטחת בתוך ממשק **Coolify** (תחת `General` / `Environment Variables`) ובתוך **Vercel** (תחת `Settings -> Environment Variables`).

מסמך זה מתעד בצורה מרוכזת את כל מה שהוקם, הוגדר והשתנה במעבר של **Spot Fitness** לשרת Postgres עצמאי ב-Hetzner, כולל הוראות התחברות ופקודות תחזוקה לעתיד.

---

## 1. סקירת הארכיטקטורה הנוכחית

```mermaid
flowchart LR
    A["משתמשים (Web / Android APK)"] --> B["Vercel (Next.js 14 App + API)"]
    B -- "HTTPS (SUPABASE_URL + SERVICE_ROLE_KEY)" --> C["Cloudflare DNS\nfitness-db.spot-base.com (DNS Only)"]
    C --> D["Hetzner VPS (spot-db-prod)\nUbuntu 24.04 | Firewall (22/80/443)"]
    D --> E["Coolify (Traefik Proxy + SSL)"]
    E --> F["Supabase Self-Hosted\nKong -> PostgREST + Postgres 17 + Storage (MinIO) + Studio"]
```

- **Vercel:** ממשיך לארח את אפליקציית ה-Next.js ונקודות הקצה (`/api/*`), ומתחבר לשרת ה-DB החדש בדומיין `https://fitness-db.spot-base.com`.
- **Hetzner Cloud:** מריץ את **Coolify `v4.7.9`** ובתוכו את סטאק **Supabase Self-Hosted** (כולל `Postgres 17.6` עם `pgvector` ו-`pg_trgm`, `PostgREST`, `Kong`, `Storage` + `MinIO` עבור קובצי APK, ו-`Studio`).
- **Cloudflare DNS:**
  - הרשומה הראשית של האפליקציה נשארת מופנית ל-Vercel.
  - נוצרה רשומת **`A`** לתת-דומיין **`fitness-db.spot-base.com`** -> כתובת IPv4 ציבורית **`2.31.147.156`**.
  - מצב Proxy: **`DNS only`** (ענן אפור כבוי) כדי ש-Traefik ב-Coolify יחדש תעודות SSL (Let's Encrypt) ללא הפרעה.

---

## 2. פרטי השרת והרשת ב-Hetzner Cloud

- **פרויקט ב-Hetzner:** `spot-fitness`
- **שם השרת:** `spot-db-prod`
- **דגם:** `CX23` (`2 vCPU`, `4 GB RAM`, `40 GB NVMe`, `20 TB` תנועה יוצאת)
- **אזור (Location):** גרמניה (`Falkenstein` / `Nuremberg`)
- **מערכת הפעלה:** `Ubuntu 24.04.5 LTS`
- **כתובות IP:**
  - IPv4 ציבורי: `2.31.147.156`
  - IPv6 ציבורי: `2a01:4f8:1c19:faba::1`
- **זיכרון Swap שהוגדר בשרת:** `4.0 GiB` בקובץ `/swapfile` (רשום קבוע ב-`/etc/fstab` כהגנה מפני קריסות OOM).
- **גיבויים אוטומטיים:** מופעלים ברמת Hetzner (בתוספת 20% לעלות השרת, שומרים גיבויים יומיים מתגלגלים ל-7 ימים).
- **חומת אש (`spot-fw`):**
  - **Inbound:** פתוחים **רק** `TCP 22` (SSH), `TCP 80` (HTTP ל-Let's Encrypt והפניה ל-HTTPS), `TCP 443` (HTTPS).
  - **סגורים לאינטרנט:** פורט `8000` (ממשק Coolify) ופורט `5432` (PostgreSQL). הגישה אליהם מתבצעת רק מתוך ה-SSH או דרך מנהרת SSH מאובטחת.

---

## 3. איך מתחברים לניהול ותחזוקה?

### א. התחברות ב-SSH לשרת (Windows PowerShell)
מפתח ה-SSH הציבורי הוגדר ב-Hetzner תחת השם **`windows-main`** (המפתח הפרטי שמור במחשב בנתיב `%USERPROFILE%\.ssh\id_ed25519`).

```powershell
ssh -i "$env:USERPROFILE\.ssh\id_ed25519" root@2.31.147.156
```

### ב. כניסה לממשק Coolify (דרך SSH Tunnel — ללא פתיחת פורט 8000)
1. פתח חלון **PowerShell** במחשב והרץ (החלון נשאר ריק/שקט כל עוד המנהרה פתוחה — זה תקין):
   ```powershell
   ssh -N -L 8000:127.0.0.1:8000 -i "$env:USERPROFILE\.ssh\id_ed25519" root@2.31.147.156
   ```
2. פתח בדפדפן במחשב: **`http://localhost:8000`**
3. התחבר עם חשבון המנהל של Coolify.
4. ניווט לשירות: **`Projects` -> `spot-fitness` -> `production` -> `supabase-jfwl29eyeub8bbnui5xcknrb`**.
5. כשתסיים לעבוד — לחץ `Ctrl + C` בחלון ה-PowerShell כדי לסגור את המנהרה.

### ג. כניסה לממשק Supabase Studio (SQL Editor, טבלאות, Storage)
- **כתובת:** **`https://fitness-db.spot-base.com`**
- **שם משתמש וסיסמה (Basic Auth של Kong):**
  נמצאים בתוך Coolify תחת:
  - `General -> Service configuration -> Admin User / Admin Password`
  - או ב-`Environment Variables` תחת **`SERVICE_USER_ADMIN`** ו-**`SERVICE_PASSWORD_ADMIN`**.

### ד. חיבור ישיר למסד הנתונים ב-SSH (לשאילתות ובדיקות)
שם קונטיינר ה-Database ב-Docker הוא **`supabase-db-jfwl29eyeub8bbnui5xcknrb`** (מריץ `supabase/postgres:17.6.1.136`).

```bash
# בדיקת תקינות כל הקונטיינרים
docker ps --format "table {{.Names}}\t{{.Status}}"

# בדיקת RAM, Swap ונפח דיסק פנוי
free -h && df -h /

# כניסה למסוף SQL ישירות בתוך Postgres
docker exec -it supabase-db-jfwl29eyeub8bbnui5xcknrb psql -U postgres -d postgres
```

---

## 4. שמות המשתנים ואיפה כל הגדרה נשמרת

### א. הגדרות שבוצעו ב-Coolify
- **`Domains` (בכרטיסיית `Supabase Kong`):**
  - דומיין: **`https://fitness-db.spot-base.com`**
  - פורט פנימי: **`8000`**
  - `Redirect HTTP to HTTPS`: **`Enabled`**
  - `Certificate resolver`: **`Server setting (letsencrypt)`**
  - *(ל-`Imgproxy` הוסר הדומיין הציבורי — אין צורך בחשיפה חיצונית שלו).*
- **`General -> Service configuration`:**
  - `PostgreSQL Database Name`: נשאר ריק / ברירת מחדל (`postgres`).
  - `Admin User` / `Admin Password`: פרטי הכניסה ל-Studio.
  - `MinIO Admin User` / `MinIO Admin Password`: גישת אחסון הקבצים הפנימית (`Storage`).
- **`Environment Variables` שהוגדרו/נבדקו ידנית ב-Coolify:**
  - **`PGRST_DB_EXTRA_SEARCH_PATH`** = `public,extensions` *(חיוני לזיהוי `pgvector` ו-`pg_trgm`)*
  - **`PGRST_DB_MAX_ROWS`** = `1000`
  - **`API_EXTERNAL_URL`** = `https://fitness-db.spot-base.com` *(או `${SERVICE_URL_SUPABASEKONG}`)*
- **מפתחות ה-API שנוצרו אוטומטית ב-Coolify (לשימוש בצד Vercel בלבד):**
  - **`SERVICE_SUPABASESERVICE_KEY`** — מפתח `service_role` (גישת שרת מלאה עוקפת RLS + הרשאות Storage).
  - **`SERVICE_SUPABASEANON_KEY`** — מפתח `anon`.

### ב. הגדרות ב-Vercel (`Settings -> Environment Variables`)
| שם המשתנה ב-Vercel | מקור הערך | הערות חשובות |
| :--- | :--- | :--- |
| `SUPABASE_URL` | `https://fitness-db.spot-base.com` | **ללא** `/rest/v1` או `/` בסוף |
| `SUPABASE_SERVICE_ROLE_KEY` | מתוך `SERVICE_SUPABASESERVICE_KEY` ב-Coolify | חיוני ב-Production (עוקף RLS ומאפשר ניהול ה-Bucket של ה-APK) |
| `SUPABASE_ANON_KEY` *(אם מוגדר)* | מתוך `SERVICE_SUPABASEANON_KEY` ב-Coolify | אופציונלי — בקוד `SUPABASE_SERVICE_ROLE_KEY` מקבל עדיפות ראשונה |
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` *(רק אם קיימים ב-Vercel)* | הדומיין ומפתח ה-`ANON` מ-Coolify | לעדכן כדי שלא יישארו ערכי Supabase הישן |

> [!IMPORTANT]
> בכל פעם שמעדכנים משתנה סביבה ב-Vercel, חובה להיכנס ללשונית **`Deployments` -> `...` -> `Redeploy`** ולהוריד את הסימון מ-**`Use existing Build Cache`**.

---

## 5. מבנה מסד הנתונים, מיגרציות ו-Storage

### א. סדר הרצת המיגרציות (כבר הורצו בהצלחה)
במקרה של הקמה מחדש בעתיד, יש להריץ ב-**SQL Editor** בדיוק לפי הסדר הזה:
1. [supabase/schema.sql](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/supabase/schema.sql)
2. [supabase/migrations/20261125_food_search_and_history.sql](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/supabase/migrations/20261125_food_search_and_history.sql)
3. [supabase/migrations/20261126_semantic_food_search.sql](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/supabase/migrations/20261126_semantic_food_search.sql) *(חובה אחרי מס' 2 — מפעיל `pgvector` עם `halfvec(768)` ומעדכן את `search_food_catalog_hybrid`)*
4. [supabase/migrations/20261125_telemetry.sql](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/supabase/migrations/20261125_telemetry.sql)
5. [supabase/migrations/20261125_ai_monitoring_rpc.sql](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/supabase/migrations/20261125_ai_monitoring_rpc.sql)
6. [supabase/migrations/20261126_ai_conversation_traces.sql](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/supabase/migrations/20261126_ai_conversation_traces.sql)
7. [supabase/migrations/20261126_role_rate_limits.sql](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/supabase/migrations/20261126_role_rate_limits.sql)
8. [supabase/migrations/20261128_catalog_images_and_sync.sql](supabase/migrations/20261128_catalog_images_and_sync.sql)
9. [supabase/migrations/20261128_hardening_and_cas.sql](supabase/migrations/20261128_hardening_and_cas.sql)
10. [supabase/migrations/20261129_lock_down_rls.sql](supabase/migrations/20261129_lock_down_rls.sql) *(removes the permissive RLS policies; apply only after `SUPABASE_SERVICE_ROLE_KEY` is confirmed in Vercel and the worker)*
11. [supabase/migrations/20261201_ai_barcode_products.sql](supabase/migrations/20261201_ai_barcode_products.sql) *(AI-resolved barcode products + lookup log; the app degrades to "AI step unavailable" if it is not applied yet)*
12. [supabase/migrations/20261201_ai_usage_events.sql](supabase/migrations/20261201_ai_usage_events.sql) *(one row per AI model call: tokens, web searches, latency, per-call detail + `get_ai_usage_stats`; feeds the admin "עלויות AI" tab; the app keeps working without it, recording to server memory only)*
13. [supabase/migrations/20261202_barcode_identities.sql](supabase/migrations/20261202_barcode_identities.sql) *(barcode + product name even without nutrition values, `upsert_barcode_identities` batch RPC; fed by scrapers / OFF dump / live lookups, read by barcode search and the AI lookup; the app keeps working without it)*
14. [supabase/migrations/20261203_ai_product_review.sql](supabase/migrations/20261203_ai_product_review.sql) *(review state of AI products: values that fail the plausibility checks are kept as `flagged` for an admin to approve / edit / block instead of being dropped; without it flagged products only live in server memory)*
15. [supabase/migrations/20261204_grounding_row_blocks.sql](supabase/migrations/20261204_grounding_row_blocks.sql) *(catalog rows an admin blocked from AI grounding / prompt references; without it block actions answer "setup required")*
16. [supabase/migrations/20261205_rate_limit_refund.sql](supabase/migrations/20261205_rate_limit_refund.sql) *(`refund_api_rate_limit`: gives back one AI quota hit after a provider failure, capped per day; also revokes `consume_api_rate_limits` from anon/authenticated; without it nothing is refunded and behaviour is as before)*
17. [supabase/migrations/20261203_food_catalog_details.sql](supabase/migrations/20261203_food_catalog_details.sql) *(1:1 side table with extra nutrients / ingredients / allergens / kosher / storage / origin / size / category path, `upsert_food_catalog_details` batch RPC; first feeder: Foodiepedia local pull; never read by search, the app works without it)*
18. [supabase/migrations/20261204_catalog_review_queue.sql](supabase/migrations/20261204_catalog_review_queue.sql) *(admin review queue for scraped products whose nutrition values were rejected: approve with corrected per-100g macros or dismiss; `upsert_catalog_review_queue` never resets a reviewed row; the app works without it)*
19. [supabase/migrations/20261206_catalog_merge_log.sql](supabase/migrations/20261206_catalog_merge_log.sql) *(log of Foodiepedia duplicate merges: both original rows are kept so an admin can review and undo a merge; without it the importer does not merge duplicates; the app works without it)*
20. [supabase/migrations/20261207_catalog_merge_log_search.sql](supabase/migrations/20261207_catalog_merge_log_search.sql) *(search text column for the merge-review card; without it the card still lists merges, just without the search filter)*
21. [supabase/migrations/20261208_trainee_logs_window.sql](supabase/migrations/20261208_trainee_logs_window.sql) *(`get_trainee_logs_window(p_id, p_from, p_to)`: returns the trainee row with `logs` limited to profile/meta keys plus the requested date range; used by MCP read tools only; without it the code falls back to the full-row read, just heavier; service_role only)*
22. [supabase/migrations/20261209_coach_alert_queue.sql](supabase/migrations/20261209_coach_alert_queue.sql) *(`coach_alert_queue` + `enqueue_coach_alert` / `claim_due_coach_alerts`: coach alert batching, trainee-activity alerts wait here 3 min (app) / 5 min (agent) and go out merged; without it alerts are sent immediately)*
23. [supabase/migrations/20261210_trainee_saved_meal_texts.sql](supabase/migrations/20261210_trainee_saved_meal_texts.sql) *(`get_trainee_saved_meal_texts(p_id)`: id, title and item names of one trainee's saved meals, for the semantic saved-meal search in `/api/food/search`; no photos or diary; without it saved meals match by name/stem only; service_role only)*
24. [supabase/migrations/20261218_trainee_ai_context.sql](supabase/migrations/20261218_trainee_ai_context.sql) *(`get_trainee_ai_context(p_id, p_from, p_to)`: slim read for `/api/ai/analyze-meal`: only the profile fields the AI prompt and the access check use + the diary days in range; no password, templates, histories, saved meals or push data; without it the route uses `get_trainee_logs_window`, just heavier; service_role only)*
25. [supabase/migrations/20261218_trainee_logged_foods.sql](supabase/migrations/20261218_trainee_logged_foods.sql) *(table `trainee_logged_foods_cache` + `get_trainee_logged_foods(p_id, p_since, p_min_age_seconds)` + `search_trainee_logged_foods(p_id, p_query, p_terms, p_limit, p_min_age_seconds)` + `list_trainee_logged_foods(p_id, p_sort, p_offset, p_limit, p_min_age_seconds)`: one grouped row per food the trainee ever logged (items + components, no history snapshots/suggestions/coach-removed items), flattened inside Postgres so the row never reaches Vercel, cached per trainee and rebuilt at most every 10 minutes after a change; for the "logged before" food search and MCP `search_food`; without it that section is empty; service_role only)*
26. [supabase/migrations/20261219_logged_foods_delta.sql](supabase/migrations/20261219_logged_foods_delta.sql) *(after #25: `trainee_logged_foods_cache` gains `content_stamp`, `prev_stamp`, `prev_rows`; the logged-food stamp becomes a hash of the list content and `get_trainee_logged_foods(p_id, p_since, p_min_age_seconds, p_delta)` can answer with only what changed since the previous version (Vercel FOT); replaces the 3-argument function; service_role only)*
27. [supabase/migrations/20261220_admin_verified_catalog.sql](supabase/migrations/20261220_admin_verified_catalog.sql) *(after #8 and #9: "SPOT verified" catalog values. `food_catalog_items` gains `values_locked`, `locked_source_values`, `locked_at`, `locked_by`; a BEFORE UPDATE trigger keeps the macros of a locked row against scrapers/importers (stale source data is ignored, a source that caught up releases the lock, anything else is queued in `catalog_source_changes`); tables `catalog_fix_suggestions`, `catalog_admin_log`, `catalog_review_state`; RPCs `catalog_admin_set_values`, `catalog_admin_publish`, `catalog_admin_resolve_source_change`, `catalog_admin_undo`, `catalog_verified_index`, `catalog_admin_review_counts`, `catalog_review_claim_digest`. Apply BEFORE deploying the code that uses it; without it the review screen answers "db error" and nothing is verified, everything else keeps working. Scenario test: `supabase/tests/admin_verified_catalog.test.sql`; service_role only)*
28. [supabase/migrations/20261223_roster_rows_window.sql](supabase/migrations/20261223_roster_rows_window.sql) *(`get_trainees_roster_rows(p_ids, p_from)`: trainee rows for the coach/admin roster with `logs` limited to the days from `p_from`, older days that carry a conversation, and non-date keys; service_role only; without it the app reads whole rows and trims them itself)*
29. [supabase/migrations/20270102_food_densities.sql](supabase/migrations/20270102_food_densities.sql) *(`food_densities`: grams per ml per food name, one AI estimate shared by everyone; without it each server instance asks the AI again after a restart)*

בנוסף הורצה ב-SQL Editor הגדלת Timeout ל-PostgREST:
```sql
ALTER ROLE authenticator SET statement_timeout = '30s';
NOTIFY pgrst, 'reload config';
```

### ב. אחסון קבצים (`Storage`)
- **Bucket עבור גרסאות אנדרואיד:** **`app-releases`** (מוגדר כ-`Public bucket`).
- ניהול והעלאה מתוך ממשק הניהול של Spot דרך [src/app/api/admin/apk-release/route.ts](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/src/app/api/admin/apk-release/route.ts).

---

## 6. תיעוד העברת הנתונים ושינויי הקוד שבוצעו

### א. העברת הנתונים מ-Supabase Cloud ל-Hetzner
- הייצוא בוצע מתוך השרת דרך **Session pooler** (פורט `5432` מעל IPv4, מכיוון שחיבור Direct של Supabase הוא IPv6-only ו-Transaction Pooler ב-`6543` שובר `pg_dump`), בפורמט בינארי (`-F c --data-only --disable-triggers -n public`) כדי לשמור במלואם את עמודות `GENERATED ALWAYS AS IDENTITY` ואת עמודות הווקטורים (`halfvec`).
- גודל קובץ ה-Dump שהועבר: `49.1 MB`.
- אומתו שלמות כל השורות לאחר השחזור, כולל:
  - `coaches`: `1`
  - `trainees`: `4`
  - `trainee_groups`: `4`
  - `nutrition_templates`: `9`
  - `food_catalog_items`: `12,419`
  - `food_with_embedding`: `12,419` (כל הווקטורים עברו תקינים)
  - `user_food_history`: `50`
  - `search_query_embeddings`: `108`
  - `ai_trace_conversations`: `12` (`ai_trace_media`: `16`)
  - `api_request_logs`: `3,402`
  - `audit_activity_events`: `718`
- הערה: בשחזור עם `postgres` מופיעות אזהרות הרשאה על `RI_ConstraintTrigger` (טריגרי מערכת של FK בטבלאות `ai_trace_*`) וכן דילוג `ANALYZE` על טבלאות מערכת פנימיות — זה תקין; סדר הטבלאות שוחזר תקין והנתונים נטענו במלואם.

### ב. שינויים שבוצעו בקוד לפני המעבר (קומיט `71e365d`)
נפתרה תקלה שבה כשל/Timeout מול DB החזיר `403 AUTH_OR_PERMISSION` ("אין הרשאה לסנכרן משימת AI למתאמן זה") ובנוסף הוקטנה תעבורת `SELECT *` בבקשות ה-AI:
- [src/lib/traineeAccess.ts](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/src/lib/traineeAccess.ts) — אימות זהות ישיר למתאמן (ללא `SELECT *`) והבחנה בין `403` לחוסר הרשאה לבין `503 AUTH_DB_UNAVAILABLE` בכשל DB.
- [src/lib/supabase.ts](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/src/lib/supabase.ts) — נוספו `loadTraineeAccessStateFromSupabase`, `loadTraineePendingAiJobsFromSupabase`, ו-`loadSingleTraineeOutcomeFromSupabase`.
- [src/lib/serverStore.ts](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/src/lib/serverStore.ts) — נוספו `authorizeTraineeAiTargetOnServer` ו-`getTraineePendingAiJobsOnServer`.
- [src/app/api/ai/analyze-meal/route.ts](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/src/app/api/ai/analyze-meal/route.ts) ו-[src/lib/telemetry/aiTelemetry.ts](file:///c:/Users/adit/Documents/Files/spot/spot-fitness/src/lib/telemetry/aiTelemetry.ts) — שימוש בבדיקות קלות משקל וסיווג שגיאות DB בבירור בניטור.

---

## 7. פקודות שימושיות לגיבוי ושחזור מהיר בעתיד

### יצירת גיבוי ידני של כל הטבלאות והווקטורים והורדתו למחשב Windows
1. ב-SSH של Hetzner:
   ```bash
   docker exec -i supabase-db-jfwl29eyeub8bbnui5xcknrb \
     pg_dump -U postgres -d postgres -n public -F c -f /tmp/spot_backup.dump
   docker cp supabase-db-jfwl29eyeub8bbnui5xcknrb:/tmp/spot_backup.dump /root/spot_backup.dump
   docker exec -i supabase-db-jfwl29eyeub8bbnui5xcknrb rm -f /tmp/spot_backup.dump
   ```
2. בחלון **PowerShell** במחשב Windows להורדת הקובץ מהשרת למחשב:
   ```powershell
   scp -i "$env:USERPROFILE\.ssh\id_ed25519" root@2.31.147.156:/root/spot_backup.dump .\spot_backup.dump
   ```

### צפייה בלוגים חיים במקרה של תקלה
- דרך Coolify UI (`http://localhost:8000`) -> לשונית **`Runtime Logs`**.
- או דרך SSH:
  ```bash
  docker logs --tail 100 supabase-rest-jfwl29eyeub8bbnui5xcknrb
  docker logs --tail 100 supabase-kong-jfwl29eyeub8bbnui5xcknrb
  docker logs --tail 100 supabase-db-jfwl29eyeub8bbnui5xcknrb
  ```

---

## 8. Catalog Worker לילי (Coolify Scheduled Task)
סנכרון קטלוג + תמונות R2 + Embeddings מחוץ ל-Vercel (ללא Timeout). הוראות הקמה מלאות, משתני סביבה ופקודות אימות: [docs/HETZNER_WORKER_COOLIFY.md](docs/HETZNER_WORKER_COOLIFY.md).
