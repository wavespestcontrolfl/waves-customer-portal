# CLAUDE.md — Waves Customer Portal

Context for Claude Code sessions working on the waves-customer-portal monorepo.

## Dev Workflow

- Work directly in the main session for routine lookups; when delegating a
  bounded search, log-read, or test subagent, pass `model: sonnet` (or `haiku`)
  so it does not inherit the main model.
- Start the app only when the authorized task needs runtime verification.
  Read-only audits and explanations do not require startup.
- Before startup, verify the selected checkout, command hooks, database
  environment, and integration side effects without printing credentials.
  Follow `docs/development.md`: run `worktree:setup` and the relevant
  `dev:doctor` preflight before managed startup. Frontend-only verification
  uses `dev:managed-client` (or standalone `dev:client`). Full startup
  requires a verified dedicated dev/preview database and isolated integrations.
  Managed `dev` checks readiness without migrating; `dev:migrate` is explicit.
- Diagnose task-relevant startup failures. Report unrelated failures and
  continue independent authorized work; do not expand the task to fix them.

## Project Overview

Waves Pest Control — family-owned, SW Florida (Manatee / Sarasota / Charlotte counties). Custom AI-native operations platform: React/Vite frontend + Express/Node.js backend + PostgreSQL, deployed on Railway.

Three interfaces:
- **Admin portal** (`/admin/*`) — owner/operator dashboard, full business management, and all new field technician UI
- **Customer portal** (`/`) — customer-facing PWA (service tracking, payments, referrals)
- **Tech portal** (`/tech/*`) — **deprecated** legacy field UI (owner 2026-10-02): do not build new features here; build new field UI in the admin portal (`/admin/*`)

## Tech Stack

- **Frontend:** React 18 + Vite. **Dual style system** — legacy inline styles + `D` palette for Tier 2 pages and residual shared-export modules; Tailwind + `components/ui` primitives for Tier 1 V2 admin pages (`check:domain-rules` blocks mixing them in one file).
- **Backend:** Express + Node.js, Knex.js
- **Database:** PostgreSQL on Railway
- **Payments:** Stripe (Payment Element — card/Apple Pay/Google Pay/ACH)
- **SMS/Voice:** Twilio (Programmable Messaging, Voice with recording + transcription, Lookup)
- **AI:** Anthropic Claude API + cross-provider routing (OpenAI/Gemini). Three ambient rules — (1) and (2) are enforced by `npm run check:domain-rules`, (3) by review: (1) **Never hardcode model IDs** — import a tier exported by `server/config/models.js`; cross-provider features go through the `ROUTES` map + `server/services/llm/call.js` and keep an automatic fallback to Claude. (2) **Every DEEP call site MUST go through `server/services/llm/deep.js` (`createDeepMessage`)** — thinking-block stripping and the OpenAI backup on refusal or failure live there; DEEP sites need `max_tokens` ≥4096. (3) **Read a Message with `anthropicText()` / `stripThinkingBlocks`, never raw `content[0]`** — always-thinking models lead with a thinking block; a direct SDK call on an Opus tier sizes `max_tokens` with `anthropicMaxTokens()` and spreads `anthropicEffortConfig()` from `server/services/llm/anthropic-wire.js`; every direct SDK call runs inside `ledgerCall` with its switchboard `laneId` (guarded by `llm-call-ledger-coverage.test.js`). Generated text uses the two-provider `TEXT_POLICIES` map + `dispatchWithFallback` (same module) — every policy crosses providers (reports: GPT-5.6 Sol → Claude Opus, with a deterministic safe-copy last resort); never run both providers in parallel in production. Everything else — tier semantics and resolution, which features run on which OpenAI / Gemini tier, fallback rules, env overrides, the call-recording and managed-agents exceptions — lives in the **`waves-llm` skill**: use it when adding or modifying any LLM call site.
- **Deployment:** Railway (portal server + client + PostgreSQL). Spoke fleet (hub + 16 spokes; registry `src/data/domains.json` in the astro repo) = Astro on Cloudflare Pages/Workers.

## Key Team Members

- **Adam Benetti** — Owner-operator: primary admin user and field technician. Design tech features in `/admin/*` for a multi-technician team (`docs/technician-provisioning-runbook.md`).
- **Virginia** — Office manager/CSR; uses Communications (`CommunicationsPageV2.jsx`) and the Pipeline Leads tab (`LeadsTabs.jsx`) daily

## Rules

1. **Only touch what you're asked to touch.** If the task is "add a tool to the Intelligence Bar," don't refactor the route file, don't update the UI theme, don't reorganize imports in unrelated files.
2. **Don't add features that weren't requested.** No "while I'm here, I also improved..."
3. **Don't guess at business logic.** Retrieve applicable owner-approved decisions and authoritative contracts first, preserving their scope. Ask when the decision is missing, conflicting, or would change; do not ask the owner to repeat an applicable decision.
4. **Match the file's existing style.** `check:domain-rules` enforces no mixing `D` palette with `components/ui` primitives in one file.
5. **Don't delete or rename existing files** without explicit instruction. Don't move files between directories.
6. **Test your SQL.** Every Intelligence Bar tool runs Knex queries against PostgreSQL. Wrap uncertain tables/columns in try/catch — don't crash a tool module on one bad query.
7. **Keep the Intelligence Bar pattern.** Tool modules export `TOOLS` + `executeTool`; wire 6 lines into the route file. Don't invent a new architecture. See `server/services/intelligence-bar/README.md` for the template.
8. **Stripe is the payment processor. Square is fully phased out.** Do not reference Square in new code.
9. **All automation and site infra is native.** Do not reference Zapier, Make, Elementor, NitroPack, RankMath, or any external automation/CMS tool in new code.
10. **Plan first for non-trivial work.** For anything beyond a small, well-specified change, present a plan and get sign-off before writing code. An already-approved plan does not need another sign-off for unchanged implementation steps. Reconfirm a material change in effect, environment, scope, or risk. Investigation and proposal-only work may proceed within their authorized scope. Bring unresolved design, functionality, and intended-behavior decisions to the owner; make routine technical execution decisions within the approved scope autonomously, including review fixes, PR splits, and re-tagging Codex. For authorized shipping tasks, own review follow-through, merge clean PRs (blast-radius ones on the `waves-ship` §5 judgment test), and continue already-authorized work in the same lane under `waves-ship` §§4–5; preserve its explicit stop conditions and narrower user instructions.
11. **When a mistake is caught, diagnose the cause.** Follow `/lesson` or `.claude/commands/lesson.md` to strengthen the existing rule, skill, regression check, or environment fix. Preserve task scope: proposal-only work returns proposed edits; authorized fixes include any necessary correction in the same change. Do not add permanent prose for temporary status or an already-clear rule. A lesson is not done until a scheduled read-only check on live data would have found the mistake without the owner, or it states `no check yet: <reason>` (`lesson.md`, "Check it on live data").
12. **Never send or trigger customer-facing communications** (SMS, email, calls) — the owner sends all. Before any prod action, check for comm side effects (editing/completing/rescheduling `scheduled_services` rows can fire confirmation/reminder SMS) and route around them.
13. **Never test on real customers' live records.** "No durable writes" is not the safety bar (e.g. slot holds block real bookings). Use the staff draft-preview paths or owner-created test records; read-only DB inspection is fine.
14. **Hands-off + exception-based by default.** Deterministic green checks auto-apply with an audit trail and no bell; only exceptions park and surface; every lane keeps an env kill switch + one-click revoke. Warn instead of hard-blocking field/tech workflows unless safety, compliance, or billing integrity requires a hard stop (owner 2026-11-27). Where a human decision is genuinely required, use the email-reply approval pattern — a tokenized email to contact@ answered by replying "approved"/"not approved", fail-closed, at-most-once (current in-repo exemplars: the newsletter proof flow in `server/services/newsletter-proof.js`, and the content-lane approvals in `server/services/content/email-approvals.js` from PR #3024, which handle only autonomous-content review kinds) — never a park-on-portal-visit queue. Never extend email-approval to customer comms, money movement, or gate flips.
15. **Find the existing mechanism before building one.** Before adding a new page, tab, AI assistant, queue, or action system, check whether the capability belongs in an existing canonical workflow (see `docs/audits/admin-simplification/capabilities.md`). Search for the nearest existing implementation first. Canonical paths that must not grow siblings: surcharge math = `computeChargeAmount` (`server/services/stripe-pricing.js`), tracker state = `server/services/track-transitions.js`, ET wall-clock = `server/utils/datetime-et.js` on the server (day steps = `addETDays`, staff work days = `addStaffWorkDays`, date-only text = `dateOnlyString`; `server/tests/date-arithmetic-home-ratchet.test.js` fails when a file gains its own addDays, setDate(getDate() + n), n * 86400000 or YYYY-MM-DD regex) and `client/src/lib/timezone.js` in React (`check:domain-rules` blocks importing `server/utils/*` into `client/src`), admin auth = `adminAuthenticate` + role check from `server/middleware/admin-auth.js` (router-level `router.use(…)` in `admin-*.js` files; per-handler on mixed public/staff routers like `badges.js`), per-user feature flags = the `user_feature_flags` DB read via `useFeatureFlag` on the client and `isUserFeatureEnabled` (`server/services/feature-flags.js`) for authoritative server-side checks, release/dark-ship gates = `GATE_*` env flags via `server/config/feature-gates.js` (distinct mechanisms — per-user capability vs deploy-wide rollout), Intelligence Bar tools = `TOOLS` + `executeTool`. Extending the canonical path beats a working local duplicate.
16. **Make the smallest coherent change.** Prefer the shared mechanism over a local workaround, but don't generalize past the demonstrated requirement: no single-use wrappers, factories, or config, and no release machinery (compat layers, dual-writes, fallback paths) beyond the standard `GATE_*` dark-ship pattern unless a specific deployment risk is named. A change gets a gate only when `waves-ship` §6 says so (owner 2026-11-05); everything else ships live.
17. **Trace the change end-to-end before claiming done.** UI → route → service → DB → response → UI state, plus side effects (webhooks, crons, SMS, cache, analytics). When a workflow spans office and field, check both admin and tech screens (owner 2026-11-28). Verify column names, APIs, and env vars against the code — never invent them. When a doc and the code disagree, follow the code and say so. For prices, gates and customer copy, live config and the newest owner ruling win.
18. **Contracts get deliberate treatment; internals don't.** Identify consumers before touching a boundary: DB schema and CHECK-constrained values, public `/:token` routes (contracts in `docs/public-route-contracts.md`), every inbound webhook payload shape — the provider owns the contract, so this covers any webhook route mounted in `server/index.js` (today: Stripe, Twilio, SendGrid, Resend, Bouncie, the ElevenLabs voice-agent), including ones added after this list, endpoints consumed by the iOS and Android apps (push/app-link payloads included), Astro spoke-fleet form posts and feeds, the retained V1 named exports, persisted identifiers. Internal shapes (a handler's private helpers, local state, query structure) may change without ceremony once their consumers are migrated — but every repository-wide correctness and security rule (AGENTS.md P0/P1: auth, parameterized SQL, surcharge math, ET handling, status constraints) still applies inside handlers.
19. **Remove the code you supersede.** When replacing behavior, delete the obsolete helper, flag read, export, or branch in the same PR unless compatibility requires keeping it. Whole-file deletions still require explicit instruction per rule 5 — propose the deletion in the PR body and leave the file until authorized. State in the PR what became obsolete.
20. **Judge complexity qualitatively, not numerically.** A simplification must remove decisions (dedupe checks, delete dead branches, table-drive repeated conditionals), not relocate them into one-use helpers to lower a metric. New tests name the observable behavior, credible regression, and gap in existing proof; extend an existing case when possible. Preserve independent contracts, including static guards. For any new test guarding money, billing, or SMS/customer comms, temporarily break the guarded production rule once locally, confirm the test fails for the intended reason, restore the source cleanly, and rerun green before pushing (owner 2026-12-02). Use the `waves-test-audit` skill for test-value audits or consolidation; ordinary changes need no sweep.
21. **New or changed admin notifications follow `docs/admin-notifications.md`.** Raise them through `raiseAdminAlert` / `composeAdminAlert` (`server/services/admin-alert-compose.js`), never a hand-written title and body. `server/tests/admin-alert-raw-callsite-ratchet.test.js` counts raw `notifyAdmin(` call sites per file and fails when a file gains one. A conversion passes without a baseline edit, so lower that file's number when you are in it.
22. **Money code calls the module that computes it.** Before new code predicts, reports or bills money, list in the PR's review map where each billing rule it needs lives, and call that function instead of writing the rule again. Homes: a visit's completion amount with the monthly-rate fallback = `completionInvoiceAmount`, dues coverage = `membershipDuesCoverVisit`, combined first-application invoice coverage = `siblingInvoiceCoverageVerdict` (all `server/services/billing-lane.js`); open self-pay invoices = `applyOpenSelfPayPredicates` (`server/services/open-balance.js`); who an invoice bills = `resolveForInvoice` (`server/services/payer.js`); a pg DATE value = `dateOnlyString` (`server/utils/date-only.js`). `server/tests/billing-rule-home-ratchet.test.js` fails when a file gains a copy of a known rule; lower a file's number when you remove one. When two copies disagree on a price or a charge, stop and ask the owner which one is right.
23. **Spending money needs the owner's yes, every time (owner 2026-10-31, reaffirmed 2026-11-27).** Before making or proposing any change that starts, restores, or raises spend (new/widened paid APIs or services, pricier SKUs/models, new crons/backfills/evals on paid keys, gate flips that trigger paid calls, paid add-ons/domains/infra), stop and report estimated spend (what it buys, unit price, $/day and $/month with math, free-tier cap, free option) and wait for explicit owner approval. Never propose or enable Twilio RCS.

## Admin UI & Design Systems

**Dual style system:** Tier 1 V2 admin pages use `components/ui` primitives + Tailwind zinc ramp; legacy/Tier 2 pages use inline styles + the `D` dark palette. Match what the file you're editing already uses; never mix them in one component (rule 4). Ambient hard lines: `alert-fg` red is for genuine alerts only (Customers V2 status indicators are the one sanctioned exception); 14px minimum readable text; never apply customer-facing brand styling inside `/admin/*` — admin stays monochrome; visual-refresh PRs are strict 1:1 on data and behavior.

Everything else — which pages are V2 and their routes, the retained V1 shared-export modules (do NOT delete or resurrect them), palettes/tokens/fonts, the Customers-colored-indicators spec, the feature-flag system — lives in the **`waves-design` skill**: use it for ANY UI work on any portal surface. Authoritative specs: `docs/design/waves-portal-ui-redesign-spec.md` (admin), `docs/design/waves-customer-facing-design-brief.md` (customer), `docs/design/DECISIONS.md` (append-only log).

# Intelligence Bar System

Natural-language AI command center embedded across admin + tech portals — one Express route (`server/routes/admin-intelligence-bar.js`), many contexts; tool modules in `server/services/intelligence-bar/{context}-tools.js` export `TOOLS` + `executeTool` (see rule 7). Three ambient rules:

1. **Write tools go through the UI-confirm trust boundary** (`write-gates.js` + its mirror contract test) — use the **`ib-write-tools` skill** for any tool that creates, updates, sends, or schedules.
2. **Every tool must pass the contract gate** (`npm run test:contracts` — schema, DB columns incl. raw SQL, execute smoke, response shape; runs in CI, warnings block). Write tools flag `sideEffects`, Claude-spawning tools flag `sonnetBacked`, UUID params declare `format: 'uuid'`.
3. **Tech portal is isolated** — `tech-tools` only, read-only, low max_tokens.

Everything else — architecture, the context→tools mapping, design decisions, the add-a-tool checklist — lives in the **`waves-ib` skill**: use it when adding or modifying any IB tool, context, or wrapper.

---

# Other Systems (Quick Reference)

**Managed Agents** — Anthropic Claude Managed Agents API. Configs are the `*-agent-config.js` files in `server/services/`. Blog Content Engine, Backlink Strategy, Customer Assistant, Lead Response, Weekly BI Briefing. No automated churn outreach to customers (owner directive); retention drafts stay owner-approved via /admin customer-intel.

**Spoke Fleet — hub + 16 Astro spoke sites on Cloudflare Pages/Workers** — hub-and-spoke SEO network across SWFL markets (Bradenton, Parrish, Palmetto, Sarasota, Venice, North Port). Multi-domain GSC integration, multi-site publishing, DataForSEO rank tracking, blog calendar. **NOT WordPress. NOT Elementor. NOT RankMath.** Do not reintroduce any of them.

**Pricing Engine** — labor rate: live `pricing_config.global_labor_rate`; read it before any price claim. Interpolated bracket pricing. Services: pest control, lawn care (grass tracks A/B/C1/C2/D), tree & shrub, mosquito (WaveGuard tiers Bronze/Silver/Gold/Platinum with tiered discounts), termite, rodent, WDO, specialty.

**Stripe** — Payment Element (card/Apple Pay/Google Pay/ACH). All customer/billing data in PostgreSQL; Stripe is processor only, not a system of record.

**Twilio** — SMS (appointment reminders with Lookup landline detection, post-service automation, review requests in `server/services/review-request.js`, manual messaging; SMS gratitude replies are disabled/future-only — see `docs/sms-gratitude-replies.md`). Voice forwarding with call recording + transcription, plus the GPT-Live Marin voice agent (`/ws/voice-live/`, `GATE_VOICE_GPT_LIVE_PRODUCTION`; old Sandy retired 2026-11-29, legacy code/env still under `server/services/voice-agent/` and `GATE_VOICE_AI_AGENT`; gates in `docs/gates-and-env.md`). Multiple numbers across 4 GBP locations + tracking numbers.

**Operator/agent tooling** — recurring prod-ops scripts (token pulls, Railway var hygiene, audit purges) live in `ops/agents/`; check its README before writing a new scratchpad script for prod access. Mutating scripts there are dry-run by default (`--execute` to write).

**Error monitoring** — investigate "what errors happened" via Sentry (org `waves-pest-control`, project `node-express`), not Railway logs (current-deploy only, ~20-line HTTP buffer). Include `Fixes NODE-EXPRESS-<id>` in the fixing commit or the Sentry issue never auto-closes.

## Environment Variables (Railway)

The catalogue of documented `GATE_*` flags and env vars (default, where it is read, what on and off do, kill behavior) is `docs/gates-and-env.md`. Not every gate has a paragraph, but every `GATE_*` the code reads has a line in the generated `docs/gate-index.md` (the files that read it). It is not loaded into sessions:

- Look a variable up by name: `grep -n 'GATE_NAME' docs/gates-and-env.md docs/gate-index.md`. Each entry is one paragraph on one line; never read the whole file.
- Document a new or changed variable there, in the same PR. Not here.
- After adding, renaming or removing a `GATE_*` variable, or reading one from a new file, run `npm run gates:index` and commit `docs/gate-index.md`; `npm run check:domain-rules` fails when that file is out of date.
- Every new `GATE_*` gets a described header line in `server/config/feature-gates.js` (` *   GATE_X=true (what it does, owner date, kill)`), so Settings → Advanced → Features shows what it does and the owner can flip it there (owner 2026-11-06). `npm run check:domain-rules` fails a gate without one; `scripts/gate-catalogue-baseline.json` lists the older gaps and only shrinks.
- This file has a 24 KB budget (`npm run check:domain-rules`); it loads into every session.
