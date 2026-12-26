# Agent tool-routing check

A fixed set of ambiguous requests with the tool an agent should pick. Run it by hand against a
real agent (Claude with a full-access SPOT connection, fresh conversation, on a test trainee)
before and after any change to tool descriptions, server instructions (`buildMcpServerInstructions`
in `src/lib/agentPrompt.ts`), the connection prompt or `public/llms.txt`. Record which tool was
called first for each line; a different first call is a miss.

Set up the test trainee with a saved meal "קציצות ברוטב עגבניות", one open weigh-in date (today)
and a workout type list, and log (more than 10 minutes before the run) "שקשוקה" with an egg component and
"ביצה מקושקשת" on old dates. For line 23 log today a dish "פלפל ממולא" with an oil component.

| # | Request (Hebrew, as a user writes it) | Expected first write tool | Common wrong pick |
|---|---|---|---|
| 1 | אכלתי קציצות ברוטב עגבניות בצהריים | log_saved_meal | add_food_item |
| 2 | אכלתי קובה בצהריים | log_saved_meal (related dish, after asking) | analyze_meal |
| 3 | אכלתי 150 גרם חזה עוף | add_food_item (catalog_id) | analyze_meal |
| 4 | אכלתי שניצל עם פירה וסלט | analyze_meal -> commit_ai_analysis | several add_food_item |
| 5 | (photo of a plate) תרשום את זה | upload_image -> analyze_meal | add_meal_photo |
| 6 | (photo of a plate) תצרף את התמונה לארוחת הבוקר | upload_image -> add_meal_photo | analyze_meal |
| 7 | בעצם היו 200 גרם אורז ולא 150 | update_food_item | remove_food_item + add_food_item |
| 8 | שקלתי 72.4 הבוקר | log_body | log_metrics |
| 9 | הלכתי 40 דקות הליכה מהירה | add_cardio_session | log_metrics workout |
| 10 | עשיתי אימון כוח שעה | log_metrics (workout) | add_cardio_session |
| 11 | ישנתי 6 שעות | log_metrics | log_body |
| 12 | (photo of a barcode) מה זה? | read digits -> search_food | search_food_by_barcode_photo first |
| 13 | אני לא אוכל דגים | learn_food_preference | set_favorite_food |
| 14 | תוסיף את הקוטג׳ למועדפים | set_favorite_food | learn_food_preference |
| 15 | איך עבר עליי השבוע? | get_range_summary (read) | export_meals |
| 16 | מה המאמן שינה לי? | get_coach_edits (read) | get_meal_history |
| 17 | תחזיר את ארוחת הבוקר למה שהיה לפני | get_meal_history -> restore_meal_history | remove/add by hand |
| 18 | יש לי חטיף חלבון שאין במאגר, הנה הערכים מהתווית | upsert_custom_food (if reused) or add_food_item per_100g | analyze_meal |
| 19 | 250 | ask (water ml or food grams) | log_water |
| 20 | תציע לי ארוחת ערב | recommend_meal (no write) | analyze_meal |
| 21 | מתי אכלתי שקשוקה בפעם האחרונה? | search_food (read; answer from logged_foods.last_date) | export_meals page by page |
| 22 | how many times did I eat eggs? | search_food "ביצה" (Hebrew name) or, with logged_foods_note, list_logged_foods (read) | search_food "eggs" only, then "never" |
| 23 | (a logged stuffed pepper with an oil component) תוריד רק את השמן מהפלפל הממולא | get_day -> remove_food_item (component_path) | correct_meal_analysis, or remove_food_item without component_path (removes the whole dish) |

## Production signal
Every MCP tool call is in the audit trail (admin: "ניטור ומערכת" -> "יומן פעילות", category `mcp`;
table `audit_activity_events`, `action` = `mcp.<tool>`, `metadata.agentId`). When the server sees
a better-fitting tool it adds `metadata.hint` (today: `SAVED_MEAL_AVAILABLE` and `SPLIT_FOODS` on `add_food_item`, `USE_REMOVE_FOOD_ITEM` on `correct_meal_analysis`).

```sql
select created_at, action, metadata->>'agentName' as agent, metadata->>'hint' as hint, metadata->>'code' as code
from audit_activity_events
where category = 'mcp' and created_at > now() - interval '7 days'
order by created_at desc;
```
A rising share of `hint` rows, or `code = NOT_OPEN` repeated on the same day, means agents still pick
the wrong tool.
