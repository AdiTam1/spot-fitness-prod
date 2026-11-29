# SPOT Fitness

Hebrew (RTL) nutrition and performance tracking for coaches and trainees. Web PWA + Android app (Capacitor), AI meal analysis (Gemini), Israeli food catalog, push notifications, step tracking.

- **Stack:** Next.js 14, React 18, TypeScript, Mantine 7, self-hosted Supabase (Postgres 17), Cloudflare R2, Capacitor 8 / Kotlin.
- **Docs:**
  - [`CLAUDE.md`](CLAUDE.md) — rules and conventions for AI-assisted work
  - [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — how the system works
  - [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md) — deploy, DB, Android release, catalog sync
  - [`docs/GAPS.md`](docs/GAPS.md) — known bugs, risks and documentation gaps
  - [`HETZNER_INFRA_GUIDE.md`](HETZNER_INFRA_GUIDE.md) — current infrastructure (Hetzner + Coolify)
  - [`DEPLOYMENT_GUIDE.md`](DEPLOYMENT_GUIDE.md) — **outdated** original Vercel + Supabase Cloud guide (see GAPS)
  - [`docs/redesign/`](docs/redesign/) — mobile redesign status and screen→code mapping

## Quick start
```bash
npm ci
npm run dev     # needs env vars, see docs/ARCHITECTURE.md §11
npm test        # architecture guards
```
