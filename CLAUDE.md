# CLAUDE.md — Waves Customer Portal

## Dev Workflow

- **Read [What's true now](docs/whats-true-now.md) first, whole.** It lists what is retired, what replaced it and the newest rulings, with sources. Before you act on an old doc, issue or code comment, or ask Adam about one, check it there and in current code. Then run `node scripts/ask-first.js <topic or file>`: it finds the rulings (newest first), merges and open PRs on it.
- Work directly in the main session for routine lookups; follow global model-routing rules for any delegated subagents (no retired Claude build workers or `xhigh`/`max` defaults).
- **Before you say "live", "on" or "fixed"**, run `node scripts/live-check.js <PR number or GATE_NAME>` and use the words after SAY. Never name a release time.
- **Finish the whole goal, and leave nothing out (owner 2026-12-30).** Before you say you are done, go through everything Adam asked in the chat, and each item on any list or picture he shared, not only your last PR. Do what he already said yes to. Tell him, without being asked, what is still open, what you chose not to do and why, and what waits on him. This adds no work he did not ask for (rules 1 and 2). `scripts/agent-finish-check.js` sends you back once if you say nothing is left.
- **Never sit and wait, and never ask twice (owner 2027-01-01).** While Codex or the tests run on one PR, start the next step Adam already approved, without asking, on its own branch ([how](.claude/skills/waves-ship/SKILL.md#5-merge-and-verify)). Fix a finding on the waiting PR first. If the next step is not approved, ask once, and carry on with what is.
- **Close a finished chat (owner 2027-01-01).** A chat is finished only when all he asked for is done or he dropped it; what it built is merged and checked live; no question waits on him; and nothing still runs, with no later check or scheduled task of this chat to come. Then write "Finished, safe to archive", say in one line what you checked, and ask once whether to archive, with the Archive button (`WrapUp`, `archive`) if you have it, or point to the chat's menu. If you used his Mac, first remind him to disconnect it. If anything is open, say what, and do not offer to archive. Archive a chat yourself only when he asks.
- **Move before you fill up (owner 2027-01-01).** Unrelated next job: fresh chat. About 70% full: move at a clean stop, unless nearly done ([how](docs/chats-move-in-time.md)).
- **If you tell Adam you will check later,** save it with `promise_check` and its answer with `answer_check` ([how](docs/claude-portal-access.md)). He does not reopen finished chats (owner 2026-12-30). Set its task once: change or delete it only if Adam asks. Repeating jobs go on [the portal's list](docs/claude-jobs.md), not in one account.
- **When Adam says "continue" some work,** read its note first (`find_notes`). Save yours with `save_note` after each finished step and before a turn ends with work left; mark it finished when done ([how](docs/claude-portal-access.md)). Either of his accounts can then carry it on.
- **Useful fact?** Save it in the [company brain](docs/company-brain.md). Search it before a blog, post, Brief or protocol.
- Start the app only when the task needs runtime verification, never for a
  read-only audit or explanation. First check the checkout, command hooks,
  database and integration side effects without printing credentials, and follow
  `docs/development.md`: `worktree:setup`, then `dev:doctor`. Frontend only:
  `dev:managed-client` (or `dev:client`). Full startup needs a verified dedicated
  dev/preview database and isolated integrations. `dev` never migrates; `dev:migrate` does.
- Diagnose startup failures that block the task. Report the others and carry on.
- **Starting another chat:** give it this repository, or put [Adam's rules for any chat](docs/rules-for-any-chat.md) in its brief. A hook stops one with neither, but **hooks run only when the chat was opened inside this repo, or holds two repos in the `waves-portal-and-astro` cloud environment**. They are on if the chat's start-up notes include "SessionStart hook additional context: Read docs/whats-true-now.md". A notice that the repositories' hooks don't run can appear even then. No such note: check the brief yourself, and run `node scripts/agent-fresh-check.js start` when you begin and `node scripts/agent-fresh-check.js push` before each push. For portal or website code, also give it the `waves-portal-and-astro` cloud environment (`list_environments` has its id): a new chat otherwise takes this one's, and `Default` has no setup script.
- **Two failed tries at one bug: start a fresh chat (owner 2026-12-30).** A failed try is a fix you ran that did not work. Stop fixing it here. Give the new chat the bug, the raw error, the branch and three lines on what you ruled out, and give Adam its link. The fix is then its job, not yours. If it fails twice too, it asks an advisor and tells Adam; no third chat.

## Project Overview

Waves Pest Control — family-owned, SW Florida (Manatee / Sarasota / Charlotte counties).

Three interfaces:
- **Admin portal** (`/admin/*`) — owner/operator dashboard, full business management, and all new field technician UI
- **Customer portal** (`/`) — customer-facing PWA (service tracking, payments, referrals)
- **Tech portal** (`/tech/*`) — **deprecated** (owner 2026-10-02): build all new field UI in `/admin/*`

## Tech Stack

- **Frontend:** React 18 + Vite. **Dual style system** — inline styles + `D` palette for legacy/Tier 2 pages; Tailwind + `components/ui` primitives for Tier 1 V2 admin pages (`check:domain-rules` blocks mixing them in one file).
- **Backend / DB / Payments / Comms:** Express + Node.js + Knex.js; PostgreSQL on Railway; Stripe Payment Element (card/Apple Pay/Google Pay/ACH; PostgreSQL is billing source of record); Twilio SMS/Voice + GPT-Live Marin (`/ws/voice-live/`, `GATE_VOICE_GPT_LIVE_PRODUCTION`; legacy code under `server/services/voice-agent/`, old Sandy retired 2026-11-29).
- **AI:** Anthropic Claude + cross-provider routing (OpenAI/Gemini). Load the **`waves-llm` skill** for any LLM call site. Three ambient rules: (1) import model tiers from `server/config/models.js` (`check:domain-rules` blocks hardcoded `claude-*` IDs) and route cross-provider calls via `ROUTES` + `server/services/llm/call.js` with Claude fallback; (2) route every DEEP call (`max_tokens >= 4096`) through `server/services/llm/deep.js` (`createDeepMessage`); (3) read messages via `anthropicText()` / `stripThinkingBlocks()`, size Opus calls with `anthropicMaxTokens()` + `anthropicEffortConfig()`, and wrap direct SDK calls in `ledgerCall` (`llm-call-ledger-coverage.test.js`).
- **Deployment:** Railway (portal + PostgreSQL); Astro hub + 16 spokes on Cloudflare Pages/Workers (`wavespestcontrol-astro`).

## Key Team Members

- **Adam Benetti** — Owner-operator: primary admin user and field tech. Field UI is for a multi-tech team (`docs/technician-provisioning-runbook.md`).
- **Virginia** — Office manager/CSR; uses Communications (`CommunicationsPageV2.jsx`) and Pipeline Leads (`LeadsTabs.jsx`) daily.

## Rules

1. **Only touch what you're asked to touch.** Do not refactor unrelated routes, themes, or imports.
2. **Don't add features that weren't requested.**
3. **Don't guess at business logic.** Retrieve owner rulings and contracts first; ask when missing or conflicting, never ask twice.
4. **Match the file's existing style.** Never mix `D` palette with `components/ui` primitives in one file (`check:domain-rules`).
5. **Don't delete, rename, or move existing files** unless instructed (for superseded whole-file deletions, follow rule 19).
6. **Test your SQL.** Intelligence Bar tools run Knex against PostgreSQL; wrap uncertain tables/columns in try/catch.
7. **Keep the Intelligence Bar pattern.** Export `TOOLS` + `executeTool` and wire 5 lines into the route (`server/services/intelligence-bar/README.md`).
8. **Stripe only — Square is retired.** Never reference Square in new code (`check:domain-rules`).
9. **Native infra only.** Never reference Zapier, Make, Elementor, NitroPack, or RankMath in new code (`check:domain-rules`).
10. **Plan first for non-trivial work.** Present a plan and get sign-off before coding; an approved plan needs no re-approval unless scope/risk/effect shifts. For authorized shipping tasks, own review follow-through, clean merges (`waves-ship` §§4–5), and explicit stop conditions.
11. **When a mistake is caught, diagnose the cause.** Follow `.claude/commands/lesson.md` to strengthen a rule, skill, or regression check plus a scheduled read-only live check (or state `no check yet: <reason>`). If what you brought was out of date, also log it and correct the doc (`docs/doc-upkeep.md`).
12. **No unasked customer comms** (SMS, email, calls) — see "Always ask Adam" below. Before any prod DB action, check `scheduled_services` triggers so edits/completions do not fire texts.
13. **Never test on real customers' live records** (slot holds block real bookings). Use `adminDraftPreview` or owner-created test records; read-only inspection is fine.
14. **Hands-off + exception-based by default.** Deterministic green checks auto-apply with an audit trail; exceptions park and keep an env kill switch. Warn instead of hard-blocking field/tech workflows unless safety, compliance, or billing integrity requires a hard stop (owner 2026-11-27). Human approvals use the at-most-once tokenized email-reply pattern (`newsletter-proof.js`, `content/email-approvals.js`), never for customer comms, money, or gate flips.
15. **Extend the existing canonical mechanism (`docs/audits/admin-simplification/capabilities.md`).** Canonical paths: `computeChargeAmount` (`stripe-pricing.js`), `track-transitions.js`, `datetime-et.js` / `client/src/lib/timezone.js` (`date-arithmetic-home-ratchet.test.js`), `admin-auth.js`, `feature-flags.js` (`useFeatureFlag`), `feature-gates.js` (`GATE_*`), and IB `TOOLS` + `executeTool`.
16. **Make the smallest coherent change.** No single-use wrappers, speculative config, or compat layers beyond `GATE_*` when `waves-ship` §6 requires one; everything else ships live.
17. **Trace end-to-end before claiming done.** UI -> route -> service -> DB -> response -> UI state + side effects; verify office + field surfaces when spanning both. Run server changes with the `verify` skill. Live config and newest owner rulings beat stale docs.
18. **Contracts get deliberate treatment; internals don't.** Protect DB schemas/CHECKs, `docs/public-route-contracts.md` (`/:token`), inbound webhooks (Stripe, Twilio, SendGrid, Resend, Bouncie, ElevenLabs), mobile app endpoints/push payloads, Astro feeds/forms, retained V1 exports, and persisted IDs. Internal helpers may change freely once callers migrate, preserving `AGENTS.md` P0/P1 invariants.
19. **Remove the code you supersede.** Delete obsolete helpers, flag reads, exports, or branches in the same PR unless compatibility requires keeping them; propose superseded whole-file deletions in the PR body unless already authorized.
20. **When a complexity or file-size fence fires, delete a branch or case.** Never extract a one-use helper just to pass the count; name observable behavior in tests. For any new test guarding money, billing, or SMS/customer comms, prove it fails on a local production break first before pushing (owner 2026-12-02).
21. **New or changed admin notifications follow `docs/admin-notifications.md`.** Use `raiseAdminAlert` / `composeAdminAlert` (`admin-alert-compose.js`), never raw `notifyAdmin(` (`admin-alert-raw-callsite-ratchet.test.js`).
22. **Money code calls the module that computes it.** Call `billing-lane.js` (`completionInvoiceAmount`, `membershipDuesCoverVisit`, `siblingInvoiceCoverageVerdict`), `open-balance.js` (`applyOpenSelfPayPredicates`), `payer.js` (`resolveForInvoice`), and `date-only.js` (`dateOnlyString`) (`billing-rule-home-ratchet.test.js`). Stop and ask if copies disagree. [Every fact's home](docs/one-home-per-fact.md).
23. **Spending money needs the owner's yes, every time** (see "Always ask Adam" below — unit price, $/day, $/mo, free option; never propose or enable Twilio RCS).
24. **AI code fences (owner 2026-12-06 "fence now"):** Keep new/rewritten functions under complexity `15`, nesting `3`, and `80` lines (`check-changed-complexity.js`), do not grow `>=1,000`-LOC prod files by `>75` net lines (`check-ai-fences.js`), and do not add new polling crons or `_internals` exports (`check:domain-rules` shrink-only `server/tests/fixtures/ai-fence-baselines.json`).
25. **Findings expire after 14 days.** Check an older finding again in current code, docs and gates before you build it or ask Adam about it. Old or new, count who it affects now and say in the question how you checked ([the rule](docs/sweep-notes.md#findings-expire-after-14-days)).
26. **One change, every place (owner 2026-12-29).** A product, rate, step or field rule changes in the plan, the Brief and SOPs, the Complete sheet, the catalog, the customer report and the knowledge base in one PR ([the list](docs/one-change-everywhere.md)). Tell Adam which places changed and which did not need it.

## Always ask Adam (every session, including phone and cloud)

Adam's shared rules (owner 2026-12-23 "share rules").

- **Settle small things yourself.** If it costs nothing, touches only staff or our own tools, and can be undone, do it and say so in one line.
- **One yes covers the whole job** (build, merge, switch on), except anything below that the yes did not name. If the result differs from the yes, ask only about the difference.
- **Say it back first.** Before you change stock, a price, what we sell or a customer's record because of something Adam said, repeat it in one line, with names and numbers, and wait for his yes. He often dictates, so a word can be wrong. If he already said yes to that exact line, go on. When it meets an earlier ruling, say what the two mean together. His yes stands until he clearly cancels it. A passing remark does not cancel it.
- **Get access before you ask or guess (owner 2026-12-28).** Never ask Adam for something our systems hold (stock, prices, customers, schedules, settings), and never work around it with a guess or "I can't see it". Look it up: `look_up` on the portal names where. If you are locked out, ask for the access in that same turn, at the start of the job:
  - Use the request that puts a yes/no or a secure form on his screen: move to the saved environment that has the key, request a credential, allow a host, add a repository, connect a connector or his computer. For live portal data, follow `docs/claude-portal-access.md`.
  - Say in one line what you need, why, and what it will make better. Ask for everything the job needs together, and only what it needs.
  - Keep working on the rest while you wait. If he says no, do not ask again for that job; say what you could not check.
  - Asking is your job; granting is his. Never go around a block, take a key in chat, or widen access without his yes.
- **A missing EPA number is yours to add (owner 2026-12-30).** Look it up on the label or EPA's site, check that name, active and strength match, and add it to the catalog in a migration. Do not ask Adam for it.
- **Look at the shared list first.** Before you ask Adam something or start a job, search [the portal's list](docs/questions-for-adam.md) (`find_notes`). Save each thing he asks for there. Ask each question once. Record his answer only in his own words, with the message it came from.
- **Always Adam's decision, even partway through a job:**
  - money or anything paid; prices and bills
  - staff pay, hiring and new duties
  - messages to customers or outsiders; customers' visits and records
  - deleting data, or anything that cannot be undone
  - logins and access
  - new public pages or routes, ads, reviews and social posts
  - law, license, safety and chemical rates
  - a new look Adam has not seen (a small change made of parts our screens already have is not new)
  - facts only Adam knows; Adam's standing rules and what agents may do
- If one of these waits on Adam, say so and finish the rest.
- **Full tests before every merge.** The `tests` workflow must finish green on the PR's final commit, and Codex must have passed it (`waves-ship` §4). After a conflict-free merge of `main`, both carry over: comment `/ready`, start no new run. A green `related tests` check (`push-tests`) is not enough. A push does not start `tests`: once Codex passes, add the `run-ci` label, or remove it if it is already there (either one starts a run), and wait for the result. If you cannot start or read that run, do not merge; say so on the PR. The `ready to merge` check says what is missing; comment `/ready` to check again. The `owner-exception` label skips the Codex half: add it only when Adam says so for that PR, and quote him there. See [the merge lock](docs/merge-lock.md).

## Advisors and Adam's Mac (owner 2026-12-28)

**You have three advisors. Use them on hard calls:** a plan with more than one good answer, a risk to money, records or the schedule, math that must be right, evidence that conflicts, or a problem you failed at twice (a bug gets a fresh chat first). Skip them for routine work.

| Advisor | What it is | How to reach it |
| --- | --- | --- |
| **Fable** | Claude Fable 5.2 | Every session, cloud included: the Agent tool with `model: "fable"`. This is Adam's standing yes to use that model for advice. |
| **Astra** | OpenAI's GPT-6.3 Astra | Adam's login on his Mac, through the Codex command line: `codex exec --sandbox read-only -m <model>`. The model is `OPENAI_FRONTIER` in `server/config/models.js`. |
| **Neon** | Google's Gemini 4 Neon | Adam's login on his Mac, through the `/agy` command there, with the model set to Gemini 4 Neon. Cloud sessions do not have that command. |

- **Fable first.** In a cloud session, connect to the Mac for Astra or Neon when Adam asks for them, or when the call is big enough that a second company's view could change it. A helper agent never connects by itself.
- **Pick the right model before you ask.** Opening the tool is not enough: it can start on another model. Choose Astra or Neon by name and check that the tool shows it. If you cannot choose it or cannot tell, do not say Astra or Neon advised.
- **Ask well.** Send the question, the evidence and the files to read, not your own answer. Advice is read-only: an advisor edits, pushes and sends nothing.
- **Astra and Neon are outside companies.** Never send them customer details, staff details, keys or passwords.
- **You still decide.** Check what they say in current code. Their yes is never Adam's yes, and never the Codex review. Name who advised in the PR body.
- **No paid keys.** Never call Astra or Neon through a paid API key without Adam's yes (rule 23).
- **Cannot reach one?** Ask Fable, say which one you could not reach, and carry on. Never say one advised when it did not.

**The Mac holds only so many cloud sessions at once, so take a place only when you need it.**

- Work in the cloud by default. Connect (`list_computer_folders`, then `request_computer_folder`) only for something that exists only there, such as the Astra and Neon logins, and do the other work first.
- If it is full or does not answer, say so once, finish everything else and do not keep asking.
- When you are done with it, tell Adam he can disconnect this session from the Mac. Only he can.

## Admin UI & Design Systems

- **Staff admin:** Follow [the phone-first contract](docs/design/admin-ui-consistency-contract.md) for new, refreshed and audited screens, including overlays. Load `waves-design`. Use Waves Admin V2, `components/ui` and `UiSurface`. See [header placement](docs/design/admin-ui-consistency-contract.md#header-placement), [section and action sliders](docs/design/admin-ui-consistency-contract.md#sliders) and [search and dictation](docs/design/admin-ui-consistency-contract.md#search-and-dictation). Keep workflows and role boundaries intact.
- **Match the other sections (owner 2026-12-22):** Before designing, mocking up or building an admin or technician screen, look at finished sections and reuse their parts. No new icon, pill, menu or control without the owner's yes. Pop-ups close with an X (`CloseButton`), never the word Close (`check:domain-rules`). Keep button labels to one word where clear, rows readable at a glance, each fact shown once, and settings in plain words with units, never as stored data. See rules 2 and 13 to 21 of [the phone-first contract](docs/design/admin-ui-consistency-contract.md#phone-first-standard).
- **Office and technician views stay the same (owner 2026-12-22):** When both roles have a feature, use one shared component. A change to one view ships for the other in the same PR, checked as an admin and as a technician (Field view). Leave out only what the technician role may not see or do, and say so in the PR body. If one side is out of scope, name it in the PR body.
- **Speed (every build, owner 2027-01-01):** Follow [the speed rules](docs/speed-rules.md). Put before and after numbers in the PR.
- **Words on any screen (admin, technician, customer):** Load `better-microcopy` before you write or change a button, question, error or other screen text. New customer or applicant wording waits for Adam's yes.
- **Charts are McKinsey style, on every surface (owner 2026-12-28):** The point comes first in one full sentence written from the chart's own numbers (fixed rules; on the Dashboard a model writes it each morning and code checks it, [decision](docs/design/decisions/2026-12-28-a-model-writes-the-dashboard-headlines.md)), then the chart that proves it. Never open with a label or a bare total. Admin: rule 24 of [the phone-first contract](docs/design/admin-ui-consistency-contract.md#phone-first-standard). Customers: [Charts](docs/design/customer-doc-style-guide.md#charts-mckinsey-style-owner-2026-12-28).
- **Mandatory visual check:** For any UI or phone-screen change, load `ui-verify`. Inspect phone (390px) and desktop (1440px) screenshots before pushing. Check both admin themes and match supplied references. Take admin pictures only with `npm run qa:admin-shot`, never from a test page of your own: that shows the old look.
- **"Anti-slop"** means No explanatory text, Fewer clicks and No clutter, then the rest of [the phone-first contract](docs/design/admin-ui-consistency-contract.md#phone-first-standard).
- **Other surfaces:** Keep outdoor contrast in `.tech-field`, customer Liquid Glass and Autopilot green. Keep legacy `D` styling for unrelated fixes. Never mix it with `components/ui` in a component. See `docs/design/waves-customer-facing-design-brief.md` for customers and `docs/design/DECISIONS.md` for history; each new decision gets its own file in `docs/design/decisions/`.

# Intelligence Bar System

One Express route (`server/routes/admin-intelligence-bar.js`) + per-context modules (`server/services/intelligence-bar/{context}-tools.js` exporting `TOOLS` + `executeTool`).
1. **Write tools go through UI-confirm** (`write-gates.js` + **`waves-ib` skill**).
2. **Contract gate (`npm run test:contracts`):** schema, raw SQL columns, smoke, non-empty plain-object response; flag `sideEffects` / `sonnetBacked` and `format: 'uuid'`.
3. **Tech portal isolation:** `tech-tools` only, read-only, low `max_tokens`. Load **`waves-ib` skill** for context mapping and tool checklists.

# Other Systems & Env Vars

- **Reading live portal data from a Claude session:** `docs/claude-portal-access.md` (look-ups, and changes, which wait for the owner's tap unless he turned "Ask me first" off; his switches in Settings > Account > Access).
- **Managed Agents:** `server/services/*-agent-config.js` (Content, Backlink, Customer Assistant, Lead Response, Weekly BI). No automated churn outreach; retention drafts stay owner-approved in `/admin`.
- **Pricing Engine:** Read live `pricing_config.global_labor_rate` before price claims. **Ops scripts:** check `ops/agents/README.md` (dry-run by default; `--execute` writes).
- **Error monitoring:** Query Sentry (`waves-pest-control` / `node-express`), not Railway's short HTTP buffer; put `Fixes NODE-EXPRESS-<id>` in the commit to auto-close.
- **Railway `GATE_*` & env vars:** Look up via `grep -n 'GATE_NAME' docs/gates-and-env.md docs/gate-index.md` (never read whole files). Document new/changed vars there in the same PR, add a described header line in `server/config/feature-gates.js`, and run `npm run gates:index` (`check:domain-rules` enforces both and this file's 24 KB cap).
