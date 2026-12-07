# MCP stage 1 — OAuth 2.1 authorization server (design, not implemented)

Status: **DRAFT for owner review. No code exists for this yet.**
Replaces the stage 0 static bearer token (`MCP_POC_TOKEN`) in `src/app/api/mcp/route.ts`.

## 0. Source reliability

The protocol facts below come from web searches of **secondary sources** (blogs, vendor guides) plus the official
Claude connector docs. The MCP spec revision cited by those sources is `2026-07-28`. Before writing code, re-read
the primary documents and fix this file if they differ:

- MCP spec: `modelcontextprotocol/docs/specification/2026-07-28/basic/authorization/index.mdx` (GitHub).
- RFC 9728 (protected resource metadata), RFC 8414 (AS metadata), RFC 7636 (PKCE), RFC 8707 (resource indicators),
  RFC 9207 (`iss` in authorization response), RFC 7009 (revocation), RFC 7591 (DCR), RFC 9700 (OAuth security BCP).
- IETF draft "OAuth Client ID Metadata Document": the draft number is **uncertain** (sources say -00 vs -02/-03).
- Claude connector authentication docs: callback URL(s), what Claude sends at registration.

Items explicitly **unverified** and to be checked first: exact Claude callback URLs (docs list
`https://claude.ai/api/mcp/auth_callback`; a `claude.com` variant is possible), whether Claude sends `scope`, whether it
requires `refresh_token` grant support, the exact DCR payload (one source says `token_endpoint_auth_method: "none"`).

## 1. Goal and non-goals

Goal: a trainee connects an agent (Claude.ai first) from the agent's own connector UI, approves access on a consent
screen inside SPOT, can see and disconnect each agent from the profile, and each agent holds a **scoped, revocable,
audience-bound** token instead of one shared secret.

Non-goals (stage 1): coach/admin access through agents; more than `water:write`; ChatGPT (owner deprioritised it,
and it is unverified whether it accepts anything but OAuth); the Instinct in-page path (it is not OAuth and stays a
documented hack — see GAPS H-section); refresh of the Android Capacitor flow.

## 2. Why OAuth at all (honest trade-off)

Stage 0 works for the owner's own account. It cannot serve other trainees: one env var = one trainee, no per-agent
disconnect, no scopes, token lives in Claude's/Instinct's vault, rotation = redeploy. OAuth is the only path that lets
each trainee self-connect. The cost is real: ~6 endpoints, 3-4 tables, a consent UI, login return-to, and a long tail of
security edge cases (section 8). If only the owner ever uses MCP, stage 0 plus rotation is cheaper and not worse.
**Decision 1 for the owner: do we really need multi-user self-connect now?**

## 3. Architecture

Same Next app hosts the authorization server (AS) and the resource server (RS = `/api/mcp`). One issuer, one origin.

Canonical origin comes from env (`APP_PUBLIC_ORIGIN`, e.g. `https://fitness.spot-base.com`), **never** from the `Host`
header or `x-forwarded-host` (spoofable; and preview URLs differ, which is exactly why the PoC could not be tested on
previews). If the env is missing or not `https://`, the whole OAuth surface answers 404 (fail closed, like stage 0).

| Endpoint | Path | Notes |
|---|---|---|
| Protected resource metadata (RFC 9728) | `/.well-known/oauth-protected-resource/api/mcp` and `/.well-known/oauth-protected-resource` | `resource` = `<origin>/api/mcp`, `authorization_servers` = `[<origin>]`, `scopes_supported`, `bearer_methods_supported: ["header"]` |
| AS metadata (RFC 8414) | `/.well-known/oauth-authorization-server` (+ optional `/.well-known/openid-configuration`) | `issuer`, endpoints, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `authorization_response_iss_parameter_supported: true`, `revocation_endpoint` |
| Authorization | `/api/oauth/authorize` (GET) | validates request, creates a consent ticket, redirects to the consent page |
| Consent page | `/connect` (server-rendered page, own minimal CSP) | requires login; shows client + redirect host + scopes; submits via `fetch` |
| Consent decision | `/api/oauth/consent` (POST) | `verifyCsrfOrigin` + session + one-time ticket |
| Token | `/api/oauth/token` (POST, form-encoded) | `authorization_code` and `refresh_token` grants |
| Revocation (RFC 7009) | `/api/oauth/revoke` (POST) | lets the agent disconnect itself |
| Registration | `/api/oauth/register` | **phase 1b**, off by default (section 6) |
| Resource | `/api/mcp` | now validates OAuth access tokens |

Next.js specifics to verify: `.well-known` directories under `src/app` work in the App Router; `src/middleware.ts`
matcher and the nonce CSP must not rewrite them; the PWA service worker must not cache or intercept `/.well-known/*`,
`/api/oauth/*`, `/connect`; Vercel must not serve a stale cached metadata response (`Cache-Control` set explicitly).

## 4. Data model (new idempotent migration `YYYYMMDD_mcp_oauth.sql`, added to the order list in `HETZNER_INFRA_GUIDE.md` §5)

All tables: RLS enabled, no policies, access only through the service role (same pattern as other server-only tables;
confirm against an existing migration before writing).

- `oauth_clients` — `client_id` (random, prefix `spotc_`), `client_name` (sanitised), `redirect_uris text[]`,
  `source` (`preregistered|dcr|cimd`), `created_at`, `last_used_at`. No secret (public clients, PKCE).
- `oauth_grants` — one row per (trainee, client) connection: `id`, `trainee_id`, `client_id`, `scopes text[]`,
  `session_version int` (pinned at consent), `created_at`, `last_used_at`, `revoked_at`, `revoked_reason`.
  This is the unit shown in the profile and the **refresh-token family**.
- `oauth_codes` — `code_hash` (sha256), `grant_draft` fields (trainee, client, scopes, redirect_uri, code_challenge,
  resource), `expires_at` (60 s), `used_at`. Consumed with a single atomic statement
  (`UPDATE … SET used_at=now() WHERE code_hash=$1 AND used_at IS NULL AND expires_at>now() RETURNING …`).
- `oauth_tokens` — `token_hash` (sha256, unique index), `grant_id`, `kind` (`access|refresh`), `expires_at`,
  `rotated_at`, `replaced_by`. Raw tokens are never stored or logged. Format: prefix + 32 random bytes base64url
  (`spot_at_…`, `spot_rt_…`) so secret scanners can recognise leaks.
- `oauth_consent_tickets` — `ticket_hash`, validated authorization request, `trainee_id` (null until logged in),
  `expires_at` (10 min), `used_at`.

Store abstraction: `src/lib/oauthStore.ts` exports an interface with a Supabase implementation and an in-memory/local-file
one used when `isSupabaseConfigured` is false (tests run against the local store, see CLAUDE.md). The atomic
single-use semantics must be implemented and tested in **both** (in-memory: a synchronous check-and-set).

Opaque hashed tokens (not JWT): instant revocation, no key management, and volume is tiny, so one indexed lookup per MCP
call is acceptable. JWT would force either a revocation list or long-lived trust. Decision recorded; reopen only if the
lookup becomes a measured problem (it must not touch `getServerDbState`; it is a keyed query, so iron rule 1 is not at risk).

Lifetimes: access token 1 h; refresh token 60 days sliding, 180 days absolute; code 60 s; consent ticket 10 min.
Cleanup: opportunistic delete of expired rows on token issue, plus the existing Vercel Cron.

## 5. Flow

1. Agent calls `POST /api/mcp` without a token → **401** with
   `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/api/mcp"`.
   This request must **not** count toward failed-auth IP throttling (section 8, E1).
2. Agent fetches PRM → AS metadata → (pre-registered client_id or DCR/CIMD) → opens
   `/api/oauth/authorize?response_type=code&client_id&redirect_uri&code_challenge&code_challenge_method=S256&state&scope&resource`.
3. `authorize` validates **before any redirect to the client** (E3), stores a consent ticket, redirects to `/connect?ticket=…`.
4. `/connect`: no session → login (return-to = `/connect?ticket=…`, same-origin only, E12); then show consent.
5. Consent POST (fetch, not form post, E5) → creates grant + code → returns `{redirect: "<redirect_uri>?code&state&iss"}`
   → page navigates with `location.assign`.
6. Agent `POST /api/oauth/token` with `code`, `code_verifier`, `redirect_uri`, `client_id`, `resource` → access + refresh token.
7. Agent calls `/api/mcp` with `Authorization: Bearer spot_at_…`. RS: hash → lookup → check not expired/revoked,
   grant not revoked, **audience/resource**, trainee `active`, scope for the called tool, then
   `logWaterForTrainee(traineeId, …, {requiredSessionVersion: grant.session_version})`.

Scopes: only `water:write` in stage 1. `tools/list` is filtered by granted scopes; each tool re-checks its scope on
call (never rely on list filtering alone). Trainee role only: a grant for a user whose role is not `trainee` is refused at
consent time and again at use time.

## 6. Client registration strategy

Options and the honest trade-offs:

- **Pre-registered client** (Claude's "Your own OAuth client"): no open registration endpoint, smallest attack surface;
  but every trainee must paste a client id into Claude's advanced settings. Fine for the owner/pilot, bad UX at scale.
- **DCR** (RFC 7591): best UX today, but an open write endpoint: abuse = table spam, redirect-URI phishing, SSRF-adjacent
  payloads. Spec marks it deprecated (to verify). Safe only with a **redirect URI allowlist** (exact `https` URIs of known
  agent apps, loopback only for explicitly allowed dev clients), per-IP + global rate limit, hard cap on total clients,
  max field lengths, and auto-expiry of clients that never completed a grant within 24 h.
- **CIMD**: preferred by the newer spec, no registration state, but the AS fetches an attacker-supplied URL = SSRF.
  Needs https-only, no redirects, DNS resolution check against private/link-local/metadata IPs (and re-check after
  connect to defeat rebinding), 5 s timeout, 5 KB cap, content-type check, cache with TTL. Not worth building before
  there is a client that needs it.

Recommendation: **1a pre-registered only** (zero registration surface, enough to prove OAuth end to end with Claude),
**1b DCR behind a flag with the allowlist**, CIMD later if Claude stops accepting DCR.
**Decision 2 for the owner.**

## 7. Revocation model

- Disconnect in profile → `grants.revoked_at`; all access tokens of the grant die at the next call (lookup joins grant).
- `/api/oauth/revoke` by the agent → same.
- Password change / "log out everywhere" bumps `sessionVersion` → grant pinned at an older version → `REVOKED` on use and
  refresh refused. Trade-off: after a password change every agent must be reconnected. Chosen because a password change
  usually implies suspected compromise; consistent with stage 0. **Decision 3 for the owner** (alternative: survive password
  change, revoke only on explicit logout-everywhere).
- Trainee becomes inactive/blocked or is deleted → refused at use (existing `INACTIVE`/`NOT_FOUND`).
- Refresh rotation: each refresh issues a new refresh token and marks the old one rotated. Presenting a rotated token
  again after the grace window revokes the whole grant (theft signal). Grace: reuse within 10 s of rotation returns
  `invalid_grant` **without** revoking, to survive a client that retried after a lost response. Honest cost: a thief
  who replays inside 10 s is not detected; they still cannot obtain a working token because the legitimate one wins.

## 8. Edge cases and bug checklist

Each item becomes a test unless marked (manual).

**Discovery / auth plumbing**
- E1. Claude probes unauthenticated first, from shared cloud egress IPs. Stage 0 counts a *missing* header as a failure
  against the IP, so probes could lock out every Anthropic user. Only *invalid presented* tokens count; missing token = plain 401.
- E2. 401 vs 403: no/invalid/expired token → 401 with `WWW-Authenticate` (+ `error="invalid_token"` when a token was sent);
  valid token missing scope → 403 `insufficient_scope`. Wrong status makes clients loop re-auth or give up silently.
- E3. Redirect URI errors must **never redirect**: unknown `client_id`, missing/mismatched `redirect_uri` render an error
  page on our origin (open-redirect guard). Errors after validation redirect with `error`, `state`, `iss`.
- E4. Exact string match of `redirect_uri` against the registered list (no prefix, no wildcard, no case folding, no
  trailing-slash tolerance); `fragment` forbidden; `https` required except explicitly allowed loopback. Registration and
  authorize must apply the **same** validator (a known failure: registration accepts a URI that authorize later rejects).
- E5. CSP `form-action 'self'` in `src/middleware.ts` blocks (in Chrome, also across redirects) a classic form POST that
  answers with a redirect to `claude.ai`. Consent must be `fetch` + `location.assign`, or the consent page must get a
  narrowly relaxed `form-action` — prefer fetch. (manual: test in Chrome, Safari, Android WebView.)
- E6. `frame-ancestors 'none'` already protects consent from clickjacking; keep it on `/connect` (test asserts the header).
- E7. Issuer/audience: tokens bound to `resource=<origin>/api/mcp`; token endpoint rejects a different `resource`; RS
  rejects tokens whose grant resource differs. No token passthrough to any upstream. Trailing-slash and case mismatch in
  `resource` normalised by one function used everywhere. Missing `resource` from a non-conforming client: default to the
  single resource (lenient) but record `resource_defaulted` in the audit row.
- E8. `iss` in the authorization response (RFC 9207) and `authorization_response_iss_parameter_supported: true`.
- E9. PKCE: S256 only (reject `plain` and missing challenge), verifier length 43–128 and charset, constant-time compare
  of the recomputed challenge, challenge stored with the code, verifier required at the token endpoint even though the client is public.
- E10. Code: single use (atomic), 60 s, bound to client_id + redirect_uri + resource + challenge. **Code replay revokes the
  grant created by that code** (RFC 6749 §4.1.2 SHOULD). Concurrent double-redeem: exactly one wins (test with `Promise.all`).
- E11. `state`: opaque passthrough, length-capped, never reflected unescaped into HTML.
- E12. Login return-to: only same-origin relative paths starting with `/connect?ticket=`; reject `//host`, `\\`, `javascript:`,
  encoded variants. The existing SPA login needs a `next` mechanism — the app is a single page, so this is new work.
- E13. Consent ticket bound to the logged-in user at consent time; a ticket created by user A cannot be approved by a
  session of user B who is handed the link (phishing: attacker starts an authorize flow for the victim's browser). Mitigation:
  ticket is created by the same browser session that approves it (cookie-bound), plus the consent screen always shows the
  client name, the **redirect host**, and the scopes. Never auto-approve, even for a previously consented client
  (one-click takeover pattern).
- E14. `client_name` is attacker-controlled under DCR: strip control and bidi characters (the product is RTL, bidi spoofing
  is a real risk), cap length, escape on render, and show a "name not verified" note.
- E15. Loopback / custom-scheme redirects (desktop agents, mcp-remote): allow only if the client is explicitly allowlisted;
  show a stronger warning; port may vary for loopback per RFC 8252 (exact match otherwise).
- E16. Token endpoint: `application/x-www-form-urlencoded` only, `Cache-Control: no-store`, `Pragma: no-cache`, no CORS,
  no credentials in URLs, generic `invalid_grant` (never say whether the code existed, expired, or was used).
- E17. Client secrets absent (public clients); if `client_secret` is sent anyway for a `none` client, ignore rather than 500.
- E18. Scope handling: unknown scope → `invalid_scope`; empty scope → default `water:write`; the issued `scope` is echoed
  in the token response even if reduced.
- E19. Body bounds (`readJsonBounded` equivalent for form bodies), duplicate parameters rejected, max param lengths.

**Concurrency / persistence**
- E20. Serverless: no in-memory state may be authoritative (rate-limit memory layer is advisory only).
- E21. Refresh race: two parallel refreshes with the same token — one wins, the other gets `invalid_grant` inside the 10 s
  grace (no revoke); outside the grace → revoke grant. Implement rotation as one atomic statement.
- E22. Grant revoked between token issue and call → next call 401 (lookup joins grant; no per-process cache of validity longer than seconds,
  default: no cache).
- E23. DB outage: RS fails closed (503 with `Retry-After`), never falls back to "allow". Limiter outage keeps the stage 0
  behaviour (fail-open for rate limiting only, never for auth).
- E24. Expired-row cleanup must not delete rows needed for reuse detection (keep rotated refresh rows until the grant's
  absolute expiry).
- E25. `sessionVersion` pin: grant stores the value at consent; `updateTraineeAtomic` check already enforces it per write.
  Verify the effective-value rule (column vs `__profile_meta.sessionVersion`) is used identically at consent time.

**Product / UX**
- E26. Not logged in when landing on `/connect`; logged in as a coach/admin (refuse with a clear Hebrew message);
  account inactive; session expired between consent render and submit (retry flow keeps the ticket).
- E27. Capacitor/Android in-app WebView and PWA: the OAuth browser handoff may open in a different browser/context from the
  logged-in one → user must log in again; document, and make the login page return-to work from a cold session. (manual)
- E28. Hebrew RTL consent copy; scopes described in plain language ("להוסיף מים ליומן שלך"), not scope strings.
- E29. Profile list shows per agent: name, connected date, last used, scopes, "disconnect". Last-used updates are throttled
  (at most once per few minutes) to avoid a write on every call.
- E30. A user with several agents: one grant per (trainee, client); reconnecting the same client replaces the old grant
  (and revokes its tokens) instead of piling up.
- E31. Audit rows gain `grantId` and `clientId` in metadata so we can answer "which agent wrote this" (stage 0 could not).
- E32. Two writes racing (agent + the app): already covered by CAS in `updateTraineeAtomic`; keep the test.
- E33. Migration not yet applied in an environment: OAuth endpoints must detect missing tables and answer 503/404, not leak SQL errors.

**Operational**
- E34. Kill switch: `MCP_OAUTH_ENABLED` must be explicitly `true`; missing = 404 on all OAuth routes **and** the RS rejects OAuth tokens
  (stage 0 token path stays until stage 1 is verified in production, then its env vars are deleted).
- E35. Never log raw tokens, codes, verifiers or redirect URLs with `code=`. Telemetry `error_message` already stores text, so sanitise.
- E36. Rate limits: authorize (per IP, generous), token (per client + IP, failures counted), consent (per user), register (strict).
  Do not penalise shared egress IPs for successful or unauthenticated-discovery traffic.
- E37. Previews cannot be used for real clients (different origin ⇒ different issuer). Test flow needs production or a stable staging origin. (manual)
- E38. Rotating the pre-registered `client_id` or changing redirect URIs invalidates grants created for it; document.
- E39. Clock: all expiry in DB time (`now()`), not app time, to avoid skew between serverless instances.

## 9. Tests

- Unit: PKCE vectors from RFC 7636 appendix B; redirect URI validator (table of accept/reject cases incl. E4/E12/E15);
  resource normaliser; token hashing; scope parser.
- Route integration (local store, per CLAUDE.md pattern): full happy path (authorize → consent → token → `/api/mcp` call →
  `log_water` write) ; each E-item marked testable; concurrent code redeem; concurrent refresh; reuse detection; grant revoke;
  sessionVersion bump; inactive trainee; scope filtering of `tools/list`; headers (no-store, frame-ancestors).
- Conformance: drive our server with the official `@modelcontextprotocol/sdk` client auth flow against a local instance.
- Architecture guard: new routes wrapped in `withTelemetryHandler`; no `getServerDbState`; no raw token logging pattern.
- Manual on production (owner): Claude.ai connect, consent, write, disconnect from profile, disconnect from Claude, password-change revoke.

## 10. Phasing

- **1a**: migration + store (Supabase + in-memory), metadata endpoints, authorize + consent + token + revoke, RS validation,
  pre-registered client, audit identity, tests. Static token path still active. Verify with Claude.ai on production.
- **1b**: profile list/disconnect UI, DCR behind flag with allowlist, cleanup job, per-user rate limits, remove static token env.
- **1c**: more scopes/tools (read tools, meals) — each is a separate security review.

## 11. Decisions needed from the owner

1. Do we need multi-user self-connect now, or is stage 0 + token rotation enough for the pilot? (section 2)
2. Registration: pre-registered only first, DCR later (recommended) — or DCR from day one? (section 6)
3. Should a password change revoke all agents (recommended) or not? (section 7)
4. Which stable origin is used for testing, given previews cannot work? (E37)

## 12. Owner decisions (2026-12-07) and revised track

- D1: build stage 1 now. Production safety rests on a fail-closed enable flag plus the full test run before deploy.
  Note: any variant still touches the main app (migration, new routes, profile UI), so "does not affect production" is only true while the flag is off.
- D2: the owner prefers manual setup (URL + token) over OAuth. Recommended and adopted as **stage 1 = per-user named personal agent tokens (PAT)**;
  OAuth (sections 3-8) is **deferred**, not deleted, and can later sit on the same grants table.
- D3: instant disconnect from the UI: a revoke control per agent plus a master switch "allow agents to act for me" that disconnects all at once.
  Instant because every MCP call looks the token up in the DB with no validity cache.

### PAT track (replaces phasing in section 10 for now)
- Table `agent_tokens`: id, trainee_id, name, token_hash (sha256, unique), scopes[], session_version, created_at, last_used_at (throttled), revoked_at.
  Raw token format `spot_pat_` + 32 random bytes base64url, shown once, never logged. Max tokens per trainee (e.g. 5).
- Profile UI (Hebrew): create token (name + scopes), copy once, list with last used, per-agent revoke, master switch (`agentsEnabled` on the trainee; checked on every call).
- RS: bearer -> hash lookup -> not revoked, trainee active, master switch on, scope allows the tool, sessionVersion pin = token's value (password change revokes; Decision 3 of section 11 still applies).
- Keep from this document: E1, E2, E20-E25, E29-E36, E39 (adapted); drop: E3-E15, E26-E28, E37, E38.
- New edge cases: token shown once and lost (create a new one); user pastes the token into a chat (revoke is the answer, so make it one click);
  creation endpoint needs `verifyCsrfOrigin` + live session + a recent-password or re-auth check; rate limit creation; cap active tokens; coach/admin accounts cannot create tokens;
  static stage 0 token env path removed once the first PAT works in production.
- Still open: should token creation require re-entering the password? (recommended: yes).

### Owner answers, round 2 (2026-12-07)
- Password change revokes agents, with a visible checkbox "disconnect agents" in the change-password form, **checked by default**.
  Consequence for the design: revocation on password change is an explicit action (mark all of the trainee's agent tokens revoked) instead of a silent
  sessionVersion pin. Unchecking leaves agents connected, which weakens the "password change = compromise response" property, so:
  the checkbox is **not offered and forced on** for forgot-password / reset flows and for any reset by a coach or admin. Audit-log the choice.
- Token creation requires re-entering the password (re-auth), plus a **mandatory checkbox** the user must tick before the token is revealed:
  "I will not paste this token into any chat (Claude, ChatGPT, Instinct or other agents). I enter it only in the agent's connector/secret settings."
- The UI offers a copyable **connection prompt without the token** (server URL, tool name, "ask me to enter the token in your connector settings, never in the chat").
  Limits to state honestly: a prompt cannot make an agent connect by itself, the token still goes into the agent's own settings field; the checkbox is a speed bump,
  not a control. Real defenses stay: hashed storage, scopes (`water:write` only, the unanswered scope question defaults to the recommendation), one-click revoke,
  master switch, per-agent audit identity, rate limits.

### Owner answers, round 3 (2026-12-07): permission presets approved
Token creation offers plain-language presets, not raw scopes:
1. "Water only" (default): `water:write`.
2. "Food diary": read the diary + add meals and water (implemented later, one group at a time, each with its own security review).
3. "Full access": every trainee-level group except password change, token management, account deletion, admin and cron. Red warning in the UI.
4. "Custom" collapsed under "Advanced".
Stored on the token as an explicit scope list (never a wildcard), so tools added later do not widen existing tokens.
Stage 1 core ships preset 1 only; the scope model and UI are built to accept the others.
Optional token expiry (e.g. 90 days) with a renewal reminder is allowed; IP allow-listing is not (shared agent egress IPs).

### Implementation note (2026-12-07): tokens stored in the trainee's profile meta, not a new table
Deviation from the PAT sketch above: no `agent_tokens` table and no migration. Entries live in `__profile_meta.agentTokens` (hash only), the token embeds
the base64url trainee id (`spot_pat_<id>.<secret>`) so lookup is one trainee read, and revocation is re-checked inside the CAS write.
Reasons: no migration to roll out, existing local/Supabase store and tests apply, per-trainee atomicity for free. Cost: a few hundred bytes on the
trainee row, `lastUsedAt` rides on writes that already happen, and the exposure listed as GAPS H15. If token volume or cross-trainee queries
(e.g. an admin view of all agents) ever matter, move to a table; the module boundary is `src/lib/agentTokens.ts`.
Done: backend, route, MCP auth path, scopes gate, tests. Not done: profile UI, password-change wiring (GAPS H12, H13).

### Implementation note: password-change revocation (2026-12-07)
Revocation is implemented as a version pin, not as a call in each password path: `AgentTokenEntry.sv` = the trainee's `sessionVersion` at creation, checked
on every call and again inside the write. All existing bumps (coach/admin credential reset, force logout, pause, ownership change, onboarding reset) therefore
revoke agents automatically. The app has no trainee self-service password change or forgot-password, so the "keep agents" checkbox from round 2 has nothing to attach to yet.
