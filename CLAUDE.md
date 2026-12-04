# CLAUDE.md — Working guide for SPOT Fitness

Loaded at the start of every session. Kept short on purpose. Details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md). Open bugs/gaps: [`docs/GAPS.md`](docs/GAPS.md).

## Language rules (owner preference)
- All code, comments, commit messages, docs, and internal reasoning: **English**.
- Explanations and questions addressed to the owner: **Hebrew**.
- End-user UI strings stay in Hebrew (the product is Hebrew/RTL).
- Tool-call descriptions and prompts written for subagents: **English**. Keep Hebrew explanations to the owner short.

## What it is
SPOT Fitness: a Hebrew (RTL) nutrition and performance tracking system for coaches and trainees. PWA + Android app (Capacitor wrapping the live website). AI meal analysis from photo/text/voice via Gemini, an Israeli food catalog (scrapers + Open Food Facts), push notifications, step counter.

## Stack
- Next.js 15 (App Router), React 19, TypeScript strict, Mantine 7. `headers()`/`cookies()`/route `params` are async in Next 15 — always `await` them. No Tailwind, no ESLint config.
- DB: **self-hosted** Supabase on Hetzner (Coolify). Postgres 17 + pgvector + pg_trgm.
- Media: Cloudflare R2 (public catalog + private media), fallback to MinIO/Supabase Storage.
- Hosting: Vercel (UI + API + Cron). Heavy worker (scrapers/images/embeddings): `Dockerfile.worker` on Hetzner.
- Android: Capacitor 8 + native Kotlin (steps, Health Connect, FCM). Built by GitHub Actions / Codemagic.
- Node 22.x.

## Commands
```bash
npm run dev        # local dev
npm run build      # Next build
npm test           # architecture guards + unit tests (tsx --test)
npm run test:guards  # guards only
npm run test:unit    # src/lib/__tests__ only (tsx)
npm run test:unit:compiled  # legacy tsc-compiled runner; cannot run the route integration tests
npm run cap:sync   # sync Capacitor to Android
```
- `npm run lint` exists but there is no ESLint config — do not rely on it (see GAPS).
- Unit/integration tests in `src/lib/__tests__/*.test.ts` run via `tsx` (supports the `@/` alias) and use `node:test`.
- Route-handler integration tests (`authRoute`, `apiAccessControl`, `dataRoute`, `bootstrapProd`) run in-process against the local-file store: `chdir` to a temp dir and clear `SUPABASE_*` env BEFORE dynamically importing the route (the store path is `<cwd>/.data`, and `isSupabaseConfigured` is evaluated at import). Each test file runs in its own process, so env/cwd changes do not leak. Route handlers take a single `NextRequest` argument; send a distinct `x-real-ip` per request to avoid the in-memory rate limiter.

## Iron rules (enforced by `scripts/architecture-guards.test.mjs`)
1. **Never** call `getServerDbState()` / `updateServerDbState()` in hot routes (list in the test). They scan the whole `trainees` table and caused 57014 timeouts and heavy egress. Use `getSingleTraineeFromServer`, `updateTraineeAtomic`, `updateServerMetaState`, `getServerMetaAndCoachesState`.
2. No `.from('trainees').select('*')` without `.eq()`/`.in()`.
3. `/api/data` must keep: windowed logs (14 days), conditional `?since=`, atomic (CAS) trainee updates, DB idempotency keys for the offline outbox.
4. Run `npm test` before committing any change to `/api/data`, `analyze-meal`, `media`, `push`.

## Code conventions
- Every route in `src/app/api/**` is wrapped in `withTelemetryHandler`; POSTs start with `verifyCsrfOrigin`, then `authenticateActiveSession` (live DB check, not just cookie signature).
- Input: `sanitizeText` / `sanitizeNumber` from `src/lib/serverAuth.ts`. Password length policy (min 8) lives in `src/lib/passwordPolicy.ts` — use it for any new place that sets a password; never hard-code a number or a default password.
- Roles: `trainee` | `coach` | `admin`. Coach↔trainee authorization via `canCoachAccessTrainee` and siblings in `serverStore.ts`.
- Schema change = new idempotent file in `supabase/migrations/` named `YYYYMMDD_name.sql`. Also update the migration order list in `HETZNER_INFRA_GUIDE.md`.
- Never put secrets in code or docs. Secrets live in Vercel env, Coolify env, GitHub Secrets, Codemagic.

## Do not read or touch
- Real `.env*` files, `*.bat` files (contain secrets), `android/app/google-services.json`, keystores (`*.jks`, `*.keystore`). Never print their content or copy it into docs.
- `.env.example` was also skipped during the first documentation pass; env var names were derived from `process.env.*` usage in code (see ARCHITECTURE §11).

## Layout (summary)
```
src/app/            single page (page.tsx) + /api/* + /download
src/components/     UI (TraineeMobileView, CoachDashboardView, AddMealDrawer, ...; ui/ = design system)
src/lib/            logic: serverStore, supabase, serverAuth, liveAuth, AI (aiFoodGrounding, geminiClient), push, media, scrapers/, telemetry/
src/workers/        catalog worker entry
scripts/            worker, seeders, media migration, architecture guards
supabase/           schema.sql + migrations/
android/            Capacitor/Kotlin project
design/, design-new/, docs/redesign/   design references and screen→code mapping
```

## Before finishing a task
- `npm test` is green.
- New env var → update ARCHITECTURE §11.
- Found a bug/debt you are not fixing now → add it to `docs/GAPS.md` instead of silently working around it.
