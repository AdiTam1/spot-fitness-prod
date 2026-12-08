# MCP stage 2 — read/write tools for trainee and coach (DRAFT for owner review)

Status: trainee side IMPLEMENTED behind `MCP_AGENT_TOKENS_ENABLED`: diary read/write, edits, history, cardio, body, preferences, personal foods, AI meal analysis and recommendations, image upload, barcode photo, meal photos, meal chat and coach edits (see GAPS H24/H25 for limits). Coach side NOT started and need the owner's decisions below. Stage 1 (personal agent tokens, `water:write`) is the base.

## Goal (owner)
Expose all read and write actions of the app through MCP, for trainees and for coaches.

## Position: do it, but in risk-ordered phases, not "all at once"
"All actions for everyone" in one release means one token type that can read and change health data of many
people, and no way to ship, test and review it safely. Each phase below is shippable alone behind its own scope
and its own flag, and gets its own security review (as already agreed for presets).

| Phase | Who | Access | Why this order |
|---|---|---|---|
| 2a | trainee | read own data | Lowest risk (own data, no mutation). Gives agents the context for 2b. |
| 2b | trainee | write own diary: meals, day metrics, workouts, water (exists), saved meals | Same owner as the data; reuses CAS + idempotency. |
| 2c | coach | read own trainees | New threat model: third-party health data, many subjects per token. |
| 2d | coach | write: feedback/replies, targets, plan, templates | Highest blast radius; last. |

Never exposed through MCP (any phase): admin routes, cron, credentials/passwords, token management, force-logout,
account or trainee deletion, coach create/delete, app policy, push sending to arbitrary users.

## Architecture
1. Do NOT proxy `/api/data` (5,800+ lines, cookie sessions, CSRF model). Write MCP tools over domain functions
   (`serverStore.ts`, meal/day helpers) and extract shared functions from the route where logic is only inline.
   Every extraction is covered by the existing `/api/data` tests first (no behaviour change).
2. Authorization is per tool call, never per connection: re-load the token owner, check status, `sv` pin, scope,
   then for coach tools `canCoachAccessTrainee(session, trainee)` on EVERY trainee id in the call. The tool never
   trusts a trainee id merely because the token is valid.
3. Iron rules from CLAUDE.md apply: no `getServerDbState()`, use `getSingleTraineeFromServer`,
   `updateTraineeAtomic`, windowed logs (14 days default, hard cap on range), CAS writes.
4. Tokens: same `spot_pat_` family. Coach tokens are bound to the coach id (`spot_pat_c...` prefix kind) so a
   trainee token can never be reused for coach data and vice versa. Scopes stay explicit lists, no wildcard.
5. Few coarse tools beat many tiny ones (context cost for the agent): e.g. `get_day`, `get_range_summary`,
   `log_meal`, `update_meal`, `delete_meal_entry` (soft, uses existing rollback history), `search_food`.

## Scopes (draft)
Trainee: `water:write` (exists), `diary:read`, `diary:write`, `foods:read` (catalog search; no personal data),
`metrics:read/write`, `chat:read/write` (later).
Coach: `coach:trainees:read` (roster), `coach:trainee-data:read`, `coach:feedback:write`, `coach:plan:write`,
`coach:templates:read/write`. A coach token carries an optional allow-list of trainee ids (default: all the
coach can access at call time).
Presets map to scope lists, each with a plain-Hebrew description (never expose raw scope names to users).

## Biggest risks and mitigations
1. **Prompt injection through stored text.** Trainee-written text (meal names, notes, chat, custom foods) is read
   by the coach's agent, which also has write tools. Mitigations: returned free text is wrapped as data and
   length-capped, tools never return instructions, coach read+write are separate scopes (default preset is
   read-only), write tools require explicit user confirmation parameters for destructive/bulk actions, and every
   write has a per-token rate cap. This is a mitigation, not a guarantee; say so in the UI.
2. **Third-party health data to an AI vendor.** A coach agent sends trainees' data to Anthropic/OpenAI/etc.
   Needs trainee-side consent. Reuse the existing sharing setting (`update-trainee-sharing`) or add an explicit
   "allow my coach's AI agent" switch, default OFF. Also review privacy policy/terms (Israeli privacy law and
   its amendments); this is a legal question for the owner, not settled here.
3. **Cross-tenant leaks.** One missed `canCoachAccessTrainee` = another coach's trainee exposed. Mitigation:
   a single authorization wrapper every coach tool must go through, plus a guard test that fails if a coach tool
   is registered without it, plus a matrix test (coach A token vs trainee of coach B for every tool).
4. **Write mistakes by the agent** (wrong day, double entry, wrong amount). Mitigations: idempotency key on every
   write, `date` required and validated (no blocked dates), returns the new state, undo via existing
   `rollback-meal-history`, per-day entry caps.
5. **Egress/DB load.** Range reads capped (<=14 days default), pagination, no full-table scans.
6. **Photos/media.** Out of scope until 2b is stable; signed URLs only, never inline bytes.

## Testing plan
Per-tool authz matrix (own/other trainee, own/other coach, revoked, expired, wrong scope, stale `sv`),
cross-tenant tests on a real DB, idempotency replay, concurrent CAS writes, range caps, output size caps,
guard test "every MCP tool declares a scope and an authorization path".

## Decisions needed from the owner
1. Approve the phase order (2a -> 2d), or reorder.
2. Coach tokens: read-only default preset, writes as separate opt-in. Agree?
3. Trainee consent switch for coach agents (default OFF) before any coach read tool ships. Agree?
4. First concrete tools for 2a/2b (proposal: `get_day`, `get_range_summary`, `search_food`, `log_meal`,
   `update_meal`, `delete_meal_entry`, `log_metrics`). Add/remove?
5. Legal/privacy review of coach-agent data flow: who owns it and when?
