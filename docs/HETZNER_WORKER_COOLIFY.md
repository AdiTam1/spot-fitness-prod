# הקמת Catalog Worker לילי ב-Hetzner דרך Coolify Scheduled Task

> [!CAUTION]
> המסמך לא מכיל סודות. את הערכים הסודיים מזינים רק ב-Coolify UI (`Environment Variables`), לא ב-Git.

## מה זה עושה
קונטיינר "ישן" (`sleep infinity`) שנבנה מ-[`Dockerfile.worker`](../Dockerfile.worker), ומשימה מתוזמנת של Coolify שמריצה בתוכו (`docker exec`) פעם ביום:

```bash
node scripts/catalog-sync-worker.mjs --direct
```

כל ריצה: סנכרון Checkpoints של 14 מקורות (Open Food Facts + 12 סקרייפרים + שופרסל) → העלאת תמונות ל-R2 → Embeddings.
**שופרסל:** נבדק בהתחלה ב-Probe של 3 בקשות. שרת Hetzner בגרמניה צפוי להיחסם, ואז שופרסל מדולג, נרשם ב-Checkpoint וב-Diagnostics ("חסום לשרת חו״ל — ינוסה שוב"), וכל השאר ממשיך. בריצה הבאה (אחרי 6 שעות; ריצה לילית יומית תמיד אחרי החלון) הוא נבדק שוב אוטומטית.

## שעת הריצה
- Vercel Cron: `0 4 * * *` (UTC) ב-[`vercel.json`](../vercel.json).
- Worker: **`0 3 * * *` (UTC)**, שעה לפני Vercel. ה-Worker (ללא Timeout) מסיים את רוב העבודה, ו-Vercel Cron מוצא מקורות שכבר עודכנו.
- Coolify מפעיל cron לפי **אזור הזמן של השרת** (Server → Settings → Timezone). ודא `UTC` או התאם את השעה.

## שלב 1 — יצירת האפליקציה ב-Coolify
(גישה ל-Coolify: מנהרת SSH לפי סעיף 3ב ב-[`HETZNER_INFRA_GUIDE.md`](../HETZNER_INFRA_GUIDE.md), ואז `http://localhost:8000`.)

1. `Projects → spot-fitness → production → + New → Application`.
2. בחר את מאגר ה-GitHub `aditam1/spot-fitness-prod`, branch: `main`. אם המאגר פרטי, חבר GitHub App או Deploy Key.
3. **Build Pack: `Dockerfile`**, **Dockerfile Location: `/Dockerfile.worker`**.
4. `Ports Exposes` ריק, בלי Domain, ו-`Health Check` כבוי. זה לא שרת Web.
5. **השבת `Auto Deploy`** (`Advanced → Auto Deploy` כבוי), וגם `Preview Deployments` כבוי, כדי ששינויי Frontend לא יבנו מחדש את ה-Worker.
6. `Resource Limits` (Advanced): Memory `1g`, Memory swap `1g`, כדי שה-Worker לא יפיל את סטאק ה-Supabase על CX23.
7. ה-CMD ב-Dockerfile הוא `sleep infinity`, ואין צורך בהגדרת Start Command.

## שלב 2 — משתני סביבה
`Environment Variables` של האפליקציה, עם **Runtime only** (בטל את `Available at Buildtime`):

| משתנה | ערך | חובה |
| :--- | :--- | :--- |
| `SUPABASE_URL` | `https://fitness-db.spot-base.com` (בלי `/` ובלי `/rest/v1`) | כן |
| `SUPABASE_SERVICE_ROLE_KEY` | `SERVICE_SUPABASESERVICE_KEY` מה-Supabase ב-Coolify | כן |
| `CLOUDFLARE_ACCOUNT_ID` | מ-Vercel | כן (תמונות R2) |
| `R2_ACCESS_KEY_ID` | מ-Vercel | כן |
| `R2_SECRET_ACCESS_KEY` | מ-Vercel | כן |
| `R2_CATALOG_BUCKET` | מ-Vercel (ברירת מחדל `fitness-catalog-media`) | מומלץ |
| `NEXT_PUBLIC_R2_PUBLIC_URL` | מ-Vercel (ברירת מחדל `https://fitness-media.spot-base.com`) | מומלץ |
| `GEMINI_API_KEY` | מ-Vercel | אופציונלי (Embeddings) |
| `SPOT_RUNNER_HOST` | `hetzner-worker` | מומלץ |
| `SPOT_SKIP_OFF_API` | `1` | מומלץ אם משתמשים ב-dump השבועי (למטה): מדלג על סריקת ה-API של OFF בריצה הלילית |

למה כתובת HTTPS ולא כתובת פנימית: ה-Worker מתחבר דרך Cloudflare DNS-only ל-Traefik בשרת עצמו, בלי הגדרת רשת Docker משותפת. ה-Worker מסרב לרוץ אם `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` חסרים (exit 2), כדי שלא תהיה "הצלחה" שקטה בלי כתיבה ל-DB.

לחץ `Deploy` פעם אחת ידנית, והקונטיינר יעלה במצב `Running`. כל שינוי במשתני סביבה דורש `Restart`, כי ה-`docker exec` יורש את סביבת הקונטיינר.

## שלב 3 — Scheduled Task
באפליקציה: `Scheduled Tasks → + Add`.

| שדה | ערך |
| :--- | :--- |
| Name | `catalog-sync-nightly` |
| Command | `node scripts/catalog-sync-worker.mjs --direct` |
| Frequency | `0 3 * * *` |
| Timeout (seconds) | `5400` (ברירת המחדל של Coolify קצרה מדי, והסנכרון עלול לקחת עשרות דקות; ה-Checkpoints ממשיכים בלילה הבא אם נחתך) |
| Container | ריק (או שם הקונטיינר של האפליקציה) |
| Enabled | כן |

## שלב 4 — הרצה ידנית ראשונה ואימות
1. בלשונית המשימה לחץ `Execute Now`, ואחר כך `Executions` ← Logs. צפוי לראות:
   ```
   [catalog-worker] openfoodfacts round=1 ...
   [catalog-worker] shufersal expected block: שופרסל חסום לשרת חו״ל ... — continuing with next source
   [catalog-worker] images batch=1 ...
   [direct-worker] Complete: {...}
   ```
2. אימות ב-DB (SSH לשרת):
   ```bash
   docker exec -it supabase-db-jfwl29eyeub8bbnui5xcknrb psql -U postgres -d postgres -c \
   "select source_id, status, runner_host, last_run_at, last_inserted_count, last_updated_count, left(last_error,60) as last_error from scraper_sync_checkpoints order by last_run_at desc;"
   ```
   ודא ש-`runner_host = 'hetzner-worker'` ושה-`last_run_at` עדכני:
   ```bash
   docker exec -it supabase-db-jfwl29eyeub8bbnui5xcknrb psql -U postgres -d postgres -c \
   "select count(*) as sources_by_worker from scraper_sync_checkpoints where runner_host = 'hetzner-worker' and last_run_at > now() - interval '2 hours';"
   ```
   אם שופרסל חסום, תראה `shufersal | error | hetzner-worker | ... | שופרסל חסום לשרת חו״ל ...`, וזה צפוי.
3. בדאשבורד האדמין, שופרסל מופיע כהודעה אינפורמטיבית ולא כמקור שבור.

## Open Food Facts: ייבוא שבועי מה-Dump (במקום ה-API)
ה-API האנונימי של OFF דוחה בוטים (503 "not available to anonymous users — all our data can be freely downloaded"), ולכן מקור OFF נטען מקובץ הייצוא הציבורי (`openfoodfacts-products.jsonl.gz`, כ-14GB דחוס): זרימה `HTTPS ← gunzip ← סינון ישראל`, בלי שמירה לדיסק ובלי טעינה לזיכרון. התהליך רץ ב-`nice` נמוך כדי לא להפריע ל-Supabase על אותו שרת.

Scheduled Task נוסף (הקובץ מתעדכן מדי יום, אבל מוצרים ישראליים חדשים עם ערכי תזונה מתווספים לאט, ולכן חודשי מספיק):

| שדה | ערך |
| :--- | :--- |
| Name | `off-dump-monthly` |
| Command | `node scripts/catalog-sync-worker.mjs --direct --off-dump` |
| Frequency | `0 1 1 * *` (ב-1 לכל חודש, 01:00 UTC) |
| Timeout (seconds) | `5400` (ריצה מלאה נמדדה: כ-22 דקות על 4.9 מיליון שורות) |

בדיקה ראשונה, בלי כתיבה ל-DB, עד 50 מוצרים ישראליים (ב-SSH):
```bash
docker exec <container> node scripts/catalog-sync-worker.mjs --direct --off-dump --dry-run --limit=50
```
בסיום תקין הצ'קפוינט `openfoodfacts` מסומן `completed`. אם ההורדה נכשלת הוא מסומן `error`.

### ניטור בדאשבורד
- **כרטיס "בריאות Worker הלילי"**, שורה "ייבוא Open Food Facts (Dump חודשי)": סטטוס (רץ עכשיו / תקין / נכשל / נראה תקוע / לא עודכן 45 ימים), מתי רץ, ומספרי הריצה (נשמרו / ישראליים / נדחו). הייבוא כותב דופק התקדמות כל כמה דקות (שורת `openfoodfacts_dump` ב-`scraper_sync_checkpoints`), ולכן אפשר לעקוב בזמן אמת, ושורה שלא התעדכנה 30 דקות מסומנת כתקועה.
- **כרטיס "דוגמאות שדולגו"**: דוגמאות לכל סיבת דחייה (עד 10 לכל סיבה, כי הדאשבורד שומר בסך הכול 30 דוגמאות לכל סיבה על פני כל המקורות) והספירה המלאה לפי סיבה. ניתן לסמן "אל תשמור שוב" לכותרות.

## אינדוקס ארוחות שמורות ומזון אישי (חיפוש סמנטי)
המשימה מכינה מראש embeddings לכל הארוחות השמורות והמזונות האישיים של כל המתאמנים הפעילים, ושומרת אותם באותה טבלת קאש שהחיפוש בממשק וב-MCP קורא ממנה (`search_query_embeddings`). בלי המשימה הם נוצרים בהדרגה, עד 4 בכל חיפוש. טקסט שכבר קיים בקאש לא נשלח שוב ל-Gemini, ולכן ריצה יומית מוסיפה רק ארוחות חדשות או ארוחות שנערכו. המשימה לא נוגעת במכסת החיפוש של המתאמנים ולא עוברת דרך Vercel.

Scheduled Task:

| שדה | ערך |
| :--- | :--- |
| Name | `personal-embeddings-daily` |
| Command | `node scripts/catalog-sync-worker.mjs --personal-embeddings` |
| Frequency | `30 2 * * *` (כל יום 02:30 UTC, לפני הסנכרון הלילי) |
| Timeout (seconds) | `2400` (המשימה עוצרת לבד אחרי 30 דקות, וממשיכה למחרת) |

הרצה ראשונה: קודם ספירה בלבד, בלי קריאות ל-Gemini (ב-SSH), ואז הרצה אמיתית (או `Execute Now` במשימה):
```bash
docker exec <container> node scripts/catalog-sync-worker.mjs --personal-embeddings --dry-run
docker exec <container> node scripts/catalog-sync-worker.mjs --personal-embeddings
```
בסוף מודפס סיכום: `trainees`, `texts`, `alreadyCached`, `created`, `missing` (ב-dry-run), `failed`, `stoppedBecause`.
- `done`: הכל מכוסה. `max_new` / `time`: הגיע לתקרה (`--max-new=3000`, `--max-minutes=30`), והריצה הבאה ממשיכה.
- `gemini_cooldown`: Gemini החזיר 429 או חריגת מכסה. עוצר בלי להציף, וממשיך בריצה הבאה.
- `not_configured`: חסר `GEMINI_API_KEY` בסביבת ה-worker. `db_error`: בעיית חיבור ל-Supabase.

### אבחון: למה ארוחה נמצאת או לא נמצאת לפי משמעות
קריאה בלבד, בלי כתיבה לקאש, כמה עשרות קריאות embedding:
```bash
node scripts/catalog-sync-worker.mjs --embed-compare --text="קובה" --text="קציצה" --query="קציצה"
```
מדפיס מטריצת דמיון בין המילים (עם שתי מילים לא קשורות כבסיס השוואה), ולכל `--query` את כל הארוחות השמורות והמזונות האישיים של המתאמנים הפעילים, מדורגים כמו בפרודקשן מול הסף. `--trainee=<id>` מצמצם למתאמן אחד. חלק 3 משווה ניסויים על אותן ארוחות: עטיפה בהקשר ("מאכל: ..."), תיאור באנגלית שנכתב על ידי מודל Flash, וציון יחסי (מרווח מעל החציון של אותה שאילתה).

## תיקון חד-פעמי: היסטוריית משקל לא ממוינת
עד 2026-12 כלי ה-MCP `log_body` הוסיף שקילה לסוף ההיסטוריה גם כשהתאריך שלה ישן יותר, אז אצל חלק מהמתאמנים
"המשקל הנוכחי" ו"ק״ג מההתחלה" חושבו מנקודה שגויה. הכלי תוקן; המשימה הזו ממיינת את ההיסטוריה הקיימת
(שורות בלי תאריך, כמו "התחלה", נשארות ראשונות) ומעדכנת את המשקל הנוכחי לשקילה האחרונה לפי תאריך.

קודם ספירה בלבד, בלי שום כתיבה (מדפיס כמה מתאמנים לא ממוינים ודוגמאות):
```bash
node scripts/catalog-sync-worker.mjs --repair-weight-history --dry-run
```
ואחרי שהמספרים נראים הגיוניים, הרצה אמיתית (כתיבה אטומית לכל מתאמן, דילוג על מי שכבר תקין):
```bash
node scripts/catalog-sync-worker.mjs --repair-weight-history
```
בסוף מודפס סיכום: `trainees`, `outOfOrder`, `repaired`, `failed`, `stoppedBecause`. ריצה חוזרת בטוחה (לא משנה מי שכבר ממוין).
אין צורך במשימה מתוזמנת: מריצים פעם אחת (אפשר דרך Scheduled Task עם Execute Now ואז מחיקה).

## פתרון תקלות
- `exit 2` + `[worker-config]`: חסר/שגוי משתנה סביבה.
- OOM: העלה `--max-old-space-size` ל-`384` ב-`Dockerfile.worker` (שורת `ENV NODE_OPTIONS`) ופרוס מחדש.
- Locked by another worker: Lease של 10 דקות מריצה קודמת, ויפוג מעצמו.
- הרצה חד-פעמית עם `--force` (עוקף דילוגי 30 יום ו-Cooldown של שופרסל): `node scripts/catalog-sync-worker.mjs --direct --force`.

## התראות מאמן מאוחדות (Coach alert batching)
התראות על פעילות מתאמן נאספות ונשלחות כהתראה אחת מאוחדת: 3 דקות אחרי הפעולה הראשונה מהאפליקציה, 5 דקות מסוכן AI. אין דגל: זה תמיד פעיל כשיש Supabase. Vercel Hobby מריץ Cron פעם ביום בלבד, לכן צריך משימה שקוראת פעם בדקה:
1. הרץ את המיגרציה `supabase/migrations/20261209_coach_alert_queue.sql` על ה-DB. כל עוד היא לא רצה, ההתראות נשלחות מיד כמו קודם.
2. ב-Coolify: Projects → spot-fitness → production → **spot-catalog-worker** → לשונית **Scheduled Tasks** → Add. כל דקה (`* * * * *`), הפקודה (ה-image הוא `node:22-slim` ואין בו `curl`, לכן משתמשים ב-node):
   `node -e "fetch('https://fitness.spot-base.com/api/cron/coach-alerts',{headers:{authorization:'Bearer '+process.env.CRON_SECRET}}).then(async r=>console.log(r.status,await r.text()))"`
   המשתנה `CRON_SECRET` חייב להיות מוגדר ב-Environment Variables של spot-catalog-worker (אותו ערך כמו ב-Vercel). **חשוב:** אחרי שהמיגרציה רצה, בלי המשימה הזו ההתראות מתעכבות.
בדיקה: תשובה `{"ok":true,"claimed":N,"sent":N}`. בלי המשימה ההתראות לא הולכות לאיבוד, אבל מתעכבות: כל פעולה חדשה שמצטרפת לתור מוציאה את מה שכבר הגיע זמנו, וה-Cron היומי של הטלמטריה מנקה את השאר.
