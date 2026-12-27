# MCP trainee side: audit report (scopes, parity with the app, bugs, Vercel budget)

Scope of the audit: every tool a personal agent token can reach through `/api/mcp` (45 tools, 11 scopes, 4 presets),
checked against what the app itself (UI and API) allows. Branch `claude/hopeful-newton-b2rthi`, nothing of it is on main
except stage 1.

## 1. Method
- A scope matrix test (`src/lib/__tests__/mcpParity.test.ts`) lists the scopes every tool needs and asserts that each
  preset lists EXACTLY the tools its scopes allow, that hidden tools cannot be called by name, and that no tool deals with
  passwords, tokens, accounts, sharing or other people.
- Revocation reaches every kind of tool (diary, preferences, upload, AI, chat, photos, coach edits): agent switch,
  suspended account, session-version bump (password change), revoked token.
- Isolation: a second trainee cannot use the first one's image ids, analysis ids, chat or photos.
- Dates: future days, days older than 14 and coach-locked days are refused by every writing tool that takes a date.
- Clear answers: failures start with a stable code (`INVALID_INPUT`, `NOT_FOUND`, `DATE_BLOCKED`, `REVOKED`, ...) and say what to do next.
- Payload sizes of every kind of answer are measured and capped in a test.
- Code reading of the app routes the tools reuse (`/api/ai/analyze-meal`, `/api/ai/recommend-meal`, `/api/chat`) and of the
  rules in `/api/data` that the direct diary tools copy (blocked dates, weight range 25-300, item clamps, history events).

## 2. Result per scope (what an agent can and cannot do)
| Scope | Tools | Parity with the app |
|---|---|---|
| `water:write` | `log_water` | Same cap per call and per day as the app; idempotent. |
| `diary:read` | `get_day`, `get_range_summary`, `get_meal_history`, `get_steps`, `get_body_overview`, `export_meals`, `list_logged_foods` | Own data only; no photos, chat, tokens, contact data. Steps are read-only and carry the "only synced when the app is opened" caveat. |
| `foods:read` | `search_food` (name or barcode) | Public catalog plus the trainee's own personal foods. |
| `diary:write` | add/remove/update item, meal time, restore history, cardio, `log_metrics`, `log_body` | Writes today and up to 14 days back freely; an older past date first fails with `OLD_DATE_CONFIRM` and a signed token (trainee + agent token + date, 6 hours) that the agent may send back only after the user confirmed the date; never on coach-locked days (`DATE_BLOCKED`) or outside the coach's window (`DATE_NOT_ACTIVE`), body metrics only when the coach opened them for that date (`NOT_OPEN`), macros computed on the server, every change leaves a meal-history event so the app's "restore" works. Never looser than the app on dates: the coach's window applies first, so the agent can never do more than the UI. |
| `prefs:read` / `prefs:write` | favorites, serving tools, units, personal foods, notification prefs | Same builders and limits as the app (shared sanitisers). Notifications can be turned ON only if a device already allowed them (`NOT_ENABLED_ON_DEVICE`); sharing a food is coach-only in the app and is not exposed. |
| `ai:use` | `analyze_meal`, `recommend_meal`, `learn_food_preference`, `search_food_by_barcode_photo`, `commit_ai_analysis` (also needs `diary:write`) | The AI tools call the app's own handlers in-process, so the AI quotas (3/min, hourly, daily), image validation and grounding are the app's. Analysis never writes; saving is a separate step. |
| `media:write` / `media:read` | `upload_image`, `get_image`, meal photos (list, view, add, remove, note) | Images only inside the trainee's own storage folder, type checked by magic bytes, max 4 per analysis, max 8 photos per meal. |
| `chat:read` / `chat:write` | meal chat read/send/edit/delete/mark-read, coach edits read/mark seen | Sending goes through `/api/chat` itself: message limits, photo rules (own `meal_chat` uploads only), own-messages-only edit and delete, idempotency and the coach notification are the app's. |

Not exposed on purpose: passwords and credentials, agent/token management, account deletion, sharing a personal food,
steps editing, day type, water goal, saved-preset chats, personal-food image, anything coach-side.

## 3. Bugs and gaps found by the audit (all fixed unless noted)
1. **Chat could be sent to a meal that does not exist** (any date, any slot id), creating an empty meal entry. The UI only
   offers chat on a logged meal. Fixed: `NOT_FOUND` unless the meal has items or an existing thread.
2. **An AI proposal could be saved twice** by calling `commit_ai_analysis` with two different idempotency keys (duplicate
   food). Fixed: item ids are derived from the proposal, a second save into the same meal answers
   `IDEMPOTENCY_CONFLICT: This analysis was already saved to this meal`.
3. **Images were stored exactly as sent** (up to 3.5 MB each) and later re-read for AI. Fixed: stored as JPEG max 1600 px
   (HEIC without a decoder is kept as is); agents get images at max 1024 px / quality 72.
4. **No shared budget for image traffic** (only a per-instance in-memory limiter, which does not hold across serverless
   instances). Fixed: per-trainee budget in the shared DB limiter (uploads 40/hour and 40/day, views 100/hour and 100/day; hour = day on purpose, the daily number is what bounds the transfer).
5. **`/api/mcp` had no `maxDuration`**, so a Gemini call inside it could hit the platform default and end as an opaque
   timeout. Fixed: `maxDuration = 60`, plus a 52 s internal wait that answers "took too long, try fewer/smaller images".
6. **No emergency switch for image traffic.** Fixed: `MCP_MEDIA_DISABLED=true` removes the image tools and the large body limit.
7. Barcode photo: a reading that fails the GTIN check digit now refunds the AI quota and says why (before it could charge for a wrong read).
8. Earlier in this work (already fixed): preset prototype-key 500, origin env rename, tool-gating by scope.

Cleanup of unused uploads (added after the audit): every upload is recorded in the trainee's own `agentUploads` list (max 100, server-owned). Each later upload sweeps that list: analysis uploads (`general`) are deleted after 24 hours, meal/chat uploads after 7 days unless the diary still refers to them. No global scan. Limit: a trainee who never uploads again keeps the leftovers of their last uploads (at most 40 a day, normally under 400 KB each). `add_meal_photo` accepts only uploads made with purpose `meal`, and the photo write tools now also need `diary:write`.

Still open (documented in `docs/GAPS.md` H24/H25): the guard is checked at the start of an in-process chat/AI call and not again inside it (a revocation in those few
milliseconds still lets that one call finish); messages sent through MCP look like ordinary trainee messages to the coach
(the audit log records the agent name); reads load the whole trainee row (H22); the in-memory 30 calls/minute limiter is per instance (the DB
limiter 600/hour and 5000/day per token is shared).

## 4. Vercel limits and the free plan
I cannot see the account's real usage, so the numbers below are what the code can add, not what the account has used.
Check Vercel > Usage for the current Fast Origin Transfer (FOT) before enabling `full_access` tokens for users.

What counts as FOT: bytes between Vercel's edge and the functions, in both directions (request bodies and responses of
every API route). Calls from a function to Supabase on Hetzner, R2 or Gemini are not FOT.

| Item | Measured / bounded size | Notes |
|---|---|---|
| Any text tool call (request + response) | 0.3-2.3 KB measured (get_day 1 KB, 14-day summary 2.3 KB, 31-day export 0.5 KB with little data, analysis 1.9 KB) | Same order as the app's own sync calls. No polling, no background traffic was added. |
| Image upload (request) | up to 4.4 MB per call, limited to 40/day per trainee | Only tokens with `media:write` may send a body above 16 KB. Typical phone photo downscaled by the agent: 0.3-1.5 MB. |
| Image view (response) | about 60-215 KB (215 KB is the worst case for a noise picture) | 100/day per trainee. |
| Worst case for ONE abusive trainee | about 200 MB/day, 6 GB/month | Realistic use is far below 1 MB/day. Several abusive trainees would add up, which is why the kill switch exists. |
| `llms.txt` | static file from the CDN, not a function | Not FOT. |

Other free-plan limits considered:
- **Function invocations**: one per tool call (as in stage 1), capped per token at 600/hour and 5000/day in the shared limiter.
- **Function duration**: `/api/mcp` is now 60 s max; the AI handlers keep their own 300 s but run inside the MCP call, so the MCP wait stops at 52 s.
- **Active CPU**: image resizing (sharp) is about tens of milliseconds per image; Gemini waits do not use CPU.
- **Gemini / AI quota**: AI tools draw from the same per-user AI quota as the phone (3/min), so agents cannot add Gemini cost beyond what a user could do in the app.
- **Storage**: images go to R2/Supabase storage (not Vercel). Unused uploads are not cleaned yet (see open items), at most 40 per trainee per day, each normally under 400 KB.
- **Supabase (Hetzner)**: reads use `getSingleTraineeFromServer` (no whole-table scans), the iron rules guard test passes. MCP read tools fetch only the requested days through the RPC `get_trainee_logs_window` (migration 20261208, falls back to the full row if missing); writes and the in-process AI/chat routes still load the full row (H22); that is database egress on your server, not Vercel.

What to do if FOT gets tight, in this order: (1) set `MCP_MEDIA_DISABLED=true` (image tools off, text tools keep working);
(2) lower the upload/view constants at the top of `src/lib/mcpMedia.ts`; (3) set `MCP_AGENT_TOKENS_ENABLED=false` to stop all agent traffic.

## 5. What was NOT verified (needs the owner)
- Real Gemini calls (photo analysis, barcode photo reading): tests run without a Gemini key (text analysis uses the built-in Hebrew fallback; the barcode reader is stubbed).
- Real clients (Claude.ai, Instinct): whether they can emit a 1-3 MB base64 image inside one tool call. The server accepts it; the client's own limits decide.
- Real Supabase/R2/MinIO storage and the real DB limiter (tests use the local-file store and an in-memory media backend).
- The UI (token creation sheet with the new permission text, dark theme) on a device.
- Real Vercel usage numbers.
