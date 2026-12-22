# Waves Pest Control — Operations Platform

AI-native operations platform for Waves Pest Control (SW Florida).
One monorepo serves three surfaces plus the automation that runs the business:

- **Admin portal** (`/admin/*`) — owner/CSR dashboard and all new field technician UI: dispatch, customers,
  estimates, communications, revenue, SEO/content, and the ⌘K Intelligence Bar.
- **Customer portal** (`/`) — customer-facing PWA: service tracking, reports,
  payments, referrals.
- **Tech portal** (`/tech/*`) — deprecated legacy field UI (new field features go in `/admin/*`).

## Stack

| Layer | Technology |
|---|---|
| Frontend | React 18 + Vite (dual style system — see `CLAUDE.md`) |
| Backend | Node.js + Express + Knex.js |
| Database | PostgreSQL on Railway (migrations in `server/models/migrations/`) |
| Payments | Stripe — Payment Element (card/Apple Pay/Google Pay/ACH) + Terminal Tap-to-Pay via `ios/WavesPay` |
| SMS/Voice | Twilio (messaging, voice recording + transcription, Lookup) |
| AI | Anthropic Claude (+ routed OpenAI/Gemini for specific features) — model tiers in `server/config/models.js`, never hardcode model IDs |
| Storage | AWS S3 (service photos, report assets) |
| Hosting | Railway; the portal builds from `deploy/portal.Dockerfile` since 2026-11-02 (#7451), which installs ffmpeg |

The marketing/SEO site (hub + spoke fleet) is a **separate repo**
(`wavespestcontrolfl/wavespestcontrol-astro`) deployed to Cloudflare Pages;
this repo's content engine writes blog posts into it via PR.

## Layout

```
server/            Express API — routes/ (160+), services/ (business logic,
                   intelligence-bar/, pricing-engine/, content/, dispatch/, …),
                   models/migrations/ (Knex), middleware/, utils/, tests/
client/            React app (all three portals)
packages/          Workspaces: affiliate-registry, blog-schema, irrigation-runtime,
                   lawn-cost-floor, report-redaction (editorial-evidence is a
                   shared module, not a workspace — no package.json)
ios/WavesPay       Stripe Terminal companion app (xcodegen; project.yml is SoT)
ops/twilio/        Studio flow contract (legacy rollback path)
scripts/           Operational scripts + git hooks (hooks/pre-push = Codex audit)
docs/              Runbooks (DEPLOYMENT.md), design system (design/decisions/, older: design/DECISIONS.md), audits
wiki/              Dispatch/service protocols (seeded into the in-app knowledge base)
.claude/skills/    Claude Code skills (ship flow, DB safety, billing, content)
```

## Development

On the owner's multi-session Mac, install dependencies through the shared queue wrapper (never bare `npm ci`; fails closed if the wrapper is unavailable). In isolated CI, cloud sandboxes, or other single-user machines, run `npm ci` instead.

```bash
~/.claude/bin/npm-ci-serial
```

```bash
npm run worktree:setup
npm run dev:managed-client # assigned frontend port; no database needed
```

For isolated backend setup, explicit migrations, debugging and worktree commands,
see [docs/development.md](docs/development.md).

Key commands:

- `npm run db:migrate` / `db:rollback` — Knex (always via `server/knexfile.js`)
- `npm run check:portal-brand` — customer-surface brand gate; **runs in Railway
  `prebuild` and a violation fails every deploy** — run before pushing `client/`
- `npm run verify:blog-schema` — blog schema vendor check (also in `prebuild`)
- `npm test` / `npm run test:contracts` — server tests / contract tests
- `npm run models:check` — compare available Anthropic models vs current tiers

## Deployment

Railway only — project `waves-pest-control`. Build, start, health check and
pre-deploy migrations are Railway service settings (Railway drops Config as
Code on 2026-12-01). See `docs/DEPLOYMENT.md` for the full
runbook. Changes that send customer comms, change prices, move money, delete
data, spend money, add a public `/:token` route, or carry a named kill-switch
risk ship dark behind `GATE_*` env switches (see `docs/gates-and-env.md`);
everything else ships live.

## Where the real documentation lives

- `CLAUDE.md` — architecture, design systems, Intelligence Bar, rules
- `AGENTS.md` — code-review rulebook (P0/P1) used by the Codex hook + bot
- `CODEX.md` — sandbox/DB setup for agent sessions
- `docs/design/decisions/` — architectural decisions, one file each (through Dec 23, 2026: `docs/design/DECISIONS.md`)
- `docs/scheduling-days-off.md` — closed days: blackouts, weekly days off, the six closed holidays, technician birthdays, tech-out, and who reads each
- `.claude/skills/` — operating procedures for ship flow, DB, billing, content
