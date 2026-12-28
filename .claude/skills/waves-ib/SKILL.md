---
name: waves-ib
description: Use when working on the Intelligence Bar — adding or changing a read or write tool, confirm trust boundary (write-gates.js), module, context, route, or pageData wrapper, or debugging why a tool does not load.
---

# Intelligence Bar — architecture and tool development

Natural-language AI command center embedded across admin + tech portals.
Replaces rigid UI elements (buttons, tabs, static panels) with conversational
queries powered by Claude.

## Architecture

```
GlobalCommandPalette (the Ask Waves box at the top of every admin page),
or a dedicated Agent Estimate / tech workflow
    ↓
POST /api/admin/intelligence-bar/query
    ↓
context param loads: base tools (admin only) + context tools
                   + context system prompt + pageData (live UI state)
    ↓
Claude (FLAGSHIP default; env-overridable via INTELLIGENCE_BAR_MODEL
        and INTELLIGENCE_BAR_TECH_MODEL) → up to 12 tool-use rounds, 60 seconds
```

One Express route serves everything: `server/routes/admin-intelligence-bar.js`.
Tool modules live in `server/services/intelligence-bar/{context}-tools.js`,
one file per context. The `context` parameter drives which tools load and
which system-prompt extension applies — no page-specific endpoints.

**Full-access exception (owner ruling 2026-10-12, `GATE_IB_TOOL_SEARCH`).**
Other admins, technicians, the tech context and the `agent_estimate` rail
follow the mapping below: the page list plus `discover_capabilities`, and a
`discover_capabilities` result merges the definitions it found into `tools` at
once. With the gate off, the owner follows the mapping too.

The search path is one login and one kind of request: a full-access login
(`ibFullAccess`, the owner) on an ordinary admin page, on the platform path
(`GATE_IB_PLATFORM`), with `GATE_IB_TOOL_SEARCH` on, on a model that accepts
Anthropic's tool search (`MODELS.anthropicSupportsToolSearch`: Opus, Sonnet and
Haiku 4.5 and later, Fable, Mythos; Opus 4.1 and earlier and any unknown id do
not) AND does NOT think by default (`MODELS.anthropicThinksByDefault`), on a
FRESH request. Both model conditions sit in `modelTakesToolSearch`
(`tool-search.js`). With an unsupported model, or a thinking model, the bar
keeps the ordinary list, as with the gate off: an unsupported model would
reject the request, and a history with search blocks and thinking blocks
cannot be rewritten. A
resumed task (`/tasks/:id/resume`, `/tasks/:id/select-target`) always runs on
the ordinary list. On the search path `initialTools` (with `scope.toolSearch`,
set by `toolSearchWanted` in `tool-search.js`) keeps the page list as the eager
tools, with `discover_capabilities` still in it as the route to owner-workflow
actions that are not tools. It adds the API's own tool search
(`tool_search_tool_bm25_20251119`, no beta header) and sends every other action
`allowed()` accepts (not `confirmed_endpoint`) with `defer_loading: true`,
sorted by name. Anthropic documents tool-selection accuracy dropping past 30 to
50 active tools, so the owner's active set stays page-sized. Deferred tools sit
outside the cached prefix and carry no `cache_control`.

Inside one live request `tools` never changes. Search blocks
(`server_tool_use`, `tool_search_tool_result`) are not `tool_use`: the loop
never executes them and passes the assistant content back unchanged;
`pause_turn` continues the turn. A `discover_capabilities` result
(`toolResultContent`) is `tool_reference` blocks only, at most 5, never mixed
with other content (the API rejects that with a 400), and the API expands them
from the deferred definitions already in `tools`. When the result also holds an
owner-workflow action, it is the plain JSON string instead.

When a task continues after a card or an interruption, `stripServerSearchBlocks`
rewrites the saved checkpoint as it is loaded: search blocks and
`tool_reference` blocks are removed (a references-only result becomes the JSON a
plain discover result has, so a tool found just before an interruption is
restored). The resumed request keeps `discover_capabilities`, and the existing
restoration loads the tools the history called or discovered. A history that
somehow holds search blocks AND thinking blocks (a model change between the
request and the resume) is not rewritten: `continuationError` refuses the resume
with `not_resumable`.

**Tool additions.** Off the search path (a model that thinks by
default, such as `claude-opus-5-5`, or a login without tool search), on a model that takes
mid-conversation tool changes (`MODELS.anthropicSupportsMidConversationTools`), a
`discover_capabilities` result does not touch `tools`: the found definitions wait in
`tool-additions.js` and go out as one `role: "system"` message of `tool_addition` blocks right
after the tool results, just before the next call (not in the final round, not after a paused
turn), with the `inline-tools-2026-09-15` beta header on every request whose messages hold one.
A sent addition message is never edited or removed: it is part of the cached prefix, and an edit
voids the later thinking blocks. The OpenAI backup, and a resume on a model without support, fold
the additions back into `tools` (`foldAdditions`). A resumed request keeps `tools` as the original request
sent it (every saved thinking block was checked against it): it drops a trailing addition before its
continuation turn (`withoutTrailingAddition`) and offers the tools it restores in a new addition
after that turn (`restore`). On the search path, or on a model without support, the found tools are
merged into `tools`. Free live
shape check: `ops/agents/ib-tool-additions-smoke.js` (token counting, no model call).

**Speed (owner 2026-12-24).** Most of a slow answer is model turns in a row, not lookups.
- *Search result.* `discover()` loads at most 4 definitions. The result holds only each tool's id and
  availability, plus `more_names` (up to 8 next matches, loadable by exact name). A new tool is found by the words
  in its name and description, so put the words staff say in the description.
- *Likely tools.* `likely-tools.js` picks up to 4 tools from the question's words before the first turn and sends
  them as a tool addition, so `tools` never changes. Add a line to `INTENTS` when a new tool answers a common question.
- *Product rates.* `get_product_info` is the one lookup for any product's rate, tank amount, water and yearly limit, for the
  office and the technician. `product-rate-card.js` reads the mix calculator (`calculatorUses`, `calculateProductMix`), so a
  rate added there reaches the bar. The open card (`visit_protocol`) is one visit's list, never the whole catalog.
- *One lookup for the past.* `get_customer_history` returns one customer's calls, texts, emails, visits and bills
  together. A new kind of customer record goes in as a source in `customer-history.js`, not as another tool.
  Its `standing` (`customer-story.js`) is where the customer is now, home by home, with the owner's decisions. Internal agents
  read the same function; an automatic writer (a draft, a reply, the phone agent) never does.
- *Current stop.* `current-stop-hint.js` adds the one customer whose visit is on site now to the page text, only
  when nobody is named and no record is open. It is a hint: never put it in the task context or `page_context`, or it
  would count as the owner naming that customer (`owner-direct.js`).
- *Ending.* `turn-limits.js` owns every way a question ends: all steps, 60 seconds, the same call failing twice, or
  an empty reply (asked once more, tools off once any tool ran, so no card or change repeats). Limits are judged
  before a model turn, never during a write. Only a real limit may say a limit was hit.

## Context → Tools Mapping

| Context | Route(s) | Extra tool module |
|---|---|---|
| `customers` | `/admin/customers`, `/admin/health` | — (base only) |
| `leads` | `/admin/leads` | `leads-tools` |
| `schedule` / `dispatch` | `/admin/schedule`, `/admin/dispatch` | `schedule-tools` |
| `dashboard` | `/admin/dashboard`, `/admin` | `dashboard-tools` |
| `seo` / `blog` | `/admin/seo`, `/admin/ppc`, `/admin/social-media` | `seo-tools` |
| `procurement` | `/admin/inventory` | `procurement-tools` |
| `revenue` | `/admin/revenue`, `/admin/invoices` | `revenue-tools` |
| `reviews` | `/admin/reviews`, `/admin/referrals` | `review-tools` |
| `comms` | `/admin/communications` | `comms-tools` |
| `tax` | `/admin/tax` | `tax-tools` |
| `banking` | (via IB) | `banking-tools` |
| `email` | (via IB) | `email-tools` |
| `estimate` | `/admin/estimates` | `estimate-tools` |
| `tech` | every technician login | `tech-tools` ONLY — no base tools, read-only, max_tokens 1024. What the app shows a technician, the bar reads too (`tech-account-reads.js`, owner 2026-12-28), and what a technician may do in the app is a card here (`tech-action-tools.js`, technician logins only) |

All admin contexts get base tools from `tools.js` (customers incl.
`create_customer` / revenue / scheduling / SMS) plus the read-only comms
subset (`COMMS_READ_TOOLS`: conversation threads, message search, SMS stats,
call log) and the email read+reply subset (`EMAIL_SHARED_TOOLS`: inbox
summary, email search, threads, draft/send reply, reply-via-SMS — the reply
writes stay UI-confirm gated) so message history and the inbox are visible
from any page. Admin-role requests additionally get ALL infra ops modules
(`INFRA_TOOLS`: ops/Railway, sentry-ops, cloudflare-ops, twilio-ops,
stripe-ops, github-ops, store-ops, growthbook, google-ads-ops, token-health,
sendgrid-ops, dataforseo-ops, gbp-ops, ga4-ops, meta-ads-ops, bouncie-ops,
apify-ops, social-ops, managed-agents-ops, job-health) on EVERY admin
context —
infra reads are context-independent, and the shared `INFRA_PROMPT` guidance
is appended for admin requests; technician tokens never see or execute them.
Admin requests on every page (not tech, not `agent_estimate`) also get the
core set `EVERY_PAGE_TOOL_NAMES` (`action-registry.js`): property add/edit/
primary, lead contact/status, stock read/adjust, products, estimate detail,
open slots, and `offer_choices` (`choice-tools.js`: tap-to-answer buttons for
a "which value?" question, returned as `choices` (plain strings) on `/query`;
display only, a tap sends exactly the button text as ordinary operator text
and never confirms a write), and `check_address` (`address-tools.js`: Google
address check, read only; run before any address write so no ZIP is guessed), and `make_chart` (`chart-tools.js`:
a chart in the answer, only for a person whose `dashboard-ai-charts` feature is
on, so `actionScope.charts` offers it per question; the rows go to the screen as
`chart` on `/query` and never to the model, and the screen writes the headline
from them in `components/dashboard/asked-chart.js`). The platform list loads all of them; the legacy list loads the
ones its modules execute (property writes are registry-only). Writes keep
their UI-confirm card. A full-access login also reaches the rest through the
API's tool search (see the full-access exception above).
Customer links ride every admin context too (`customer-link-tools.js`,
admin-only, carded): `create_customer_link` builds any kind the composer's
Insert Link sheet offers (except review request, Auto Pay, which has its own tool
(`send_autopay_setup_link`, below), the card request link, which stays
on the composer / visit card because it can enroll a saved card for Auto Pay, the payer
statement, which needs the payer's AP phone, and contract signing, whose send
needs the composer's own Insert Link state) through the SAME exported route handlers
(`customerLinkInsert` / `rescheduleLinkInsert` / `reserviceLinkInsert` on
`routes/admin-communications.js`) and sends nothing. The
composer's `/sms` route is the only sender that records some kinds (card
claim, contract activation, prep/statement marks, project claim,
consultation lead), so `comms-tools` `customerLinkSendRefusal` makes
`send_sms` / `reply_via_sms` refuse a body carrying one of those or an Auto
Pay link — never re-implement that bookkeeping in a tool.
`send_autopay_setup_link` (same file, admin-only, carded) texts or emails one
customer their 30-day Auto Pay setup link through `autopay-setup-link.js`: the
preview and commit use the service's OWN functions (`setupLinkIneligibility`,
`findSavedMethodForAutoSecure`, `autopayDeliveryPreflight`), never a copy of
their checks, and the commit is one `requestAutopaySetupLink` call with
`requireDeliverable: true`, `allowAutoSecure: false` and the `expectedRecipient`
the card showed. It refuses a customer with a saved card (enrolling one turns
Auto Pay on: a billing change for the Customers page), sends no `inline` link
(a link-only Auto Pay link stays on the Customers page button), and never
returns the bearer link.
`search_quick_links` (same file, admin-only, read, scope `none`) searches the
composers' Quick Links (the two static portal links, mirrored from
`composerLinks.js` and pinned by the tool test, then `link-library.js`
`listLinks`: office Google review links, the manual rows, every sitemap page)
with the sheet's every-word match and returns each row's ready
`{clause}: {url}` line for a text, email, blog post or note. No row carries a
customer token, so `send_sms` / `draft_sms` carry them to any customer. It
loads by domain on comms and through `PAGE_EXTRA_TOOL_NAMES` on the customers,
dashboard, schedule, dispatch, seo, blog, email, reviews and leads pages; not
`EVERY_PAGE_TOOL_NAMES` (the Estimates list is capped under 40). How-to
guides stay client-only.
Tech portal is isolated — no base tools, strictly read-only, lower
max_tokens for field speed.

## Key Design Decisions

- **One route, many contexts.** No page-specific API endpoints.
- **Base tools always loaded on admin contexts.** Any admin page can answer
  "how many active customers?" even if it's the SEO page.
- **Tech portal is isolated.** Only `tech-tools` loads. All read-only.
  Field-speed max_tokens.
- **Write operations require UI confirmation (issue #1568).** See `## Write Tools & Confirm Trust Boundary` below (merged from the retired `ib-write-tools` skill).
- **Admin contexts use `GlobalCommandPalette`.** `AdminLayoutV2` mounts
  the box once above the page, for every login; a customer record open over the
  page hosts it through `setAskSlot`. A page with a record open on it publishes
  the id with `usePublishIntelligenceBarPageData` so "this invoice" resolves; update the palette's route context mapping instead of adding another
  page-level embed. The former admin embeds were retired. The dedicated
  `AgentEstimatePage` uses `useIntelligenceBar` with `buildPageData` and
  imports `AttachIcon` from `IntelligenceBarShell` — retain that hook and
  shared module. `WdoIntelligenceBar` remains a separate, active surface.
- **Some tools spawn their own Claude calls.** `run_price_lookup`,
  `draft_sms_reply` — they call Claude internally for content generation.
  Flag such tools `sonnetBacked` so contract-test smoke skips them.

## Write Tools & Confirm Trust Boundary

The trust boundary is unconditional (`GATE_IB_UI_CONFIRM` is retired and ignored); the emergency stop is `IB_WRITES_DISABLED=true`. An IB write tool never executes from the model loop:

1. The tool call returns a **preview** (no side effects).
2. The route persists a pending action in `ib_pending_actions` (actor-bound, payload hash, single-use).
3. The client renders a Confirm/Cancel card (`PendingActionsCard`).
4. Only the operator's click commits via `/confirm-action` — never a model tool, and the pending id is never model-visible.

- **Owner-direct narrow exception (owner ruling 2026-10-01, PR #5563):** Under `GATE_IB_OWNER_DIRECT=true` AND `GATE_IB_PLATFORM=true`, the full-access owner login (`ibFullAccess`) commits internal edits listed in `services/intelligence-bar/owner-direct.js` (`OWNER_DIRECT_TOOL_NAMES` + `executesWithoutCard`) in the same turn through `OwnerDirect.runDirectCommit` -> `commitPendingAction` (pins, receipt, audit row, and `IB_WRITES_DISABLED` unchanged). Customer messages, money, bulk, grouped-visit, address, stock, and customer-copy writes are never direct. Limits (owner 2026-10-02): `>=3` same-tool direct edits in one request fail as `owner_direct_bulk_limit` (use the bulk tool card); `update_customer` `notes` edits over non-empty `crm_notes` keep their card naming what they replace (`preview.notes_replaced`, `pinned_notes_replaced`).
- **Card life (owner 2026-10-12):** Default `10` minutes (`TTL_MINUTES`). Only pinned internal-edit tools in `LONG_TTL_TOOL_NAMES` (`server/services/intelligence-bar/pending-actions.js`, frozen by `server/tests/intelligence-bar-pending-actions.test.js`) stay open `60` minutes; each must re-check a commit-time pin and must never send customer messages, move money, delete/merge, book/move visits, or write outside services.
- **Adding a new write tool — checklist:**
  1. Implement `TOOLS` + `executeTool` in `server/services/intelligence-bar/{context}-tools.js`.
  2. **Register it in `server/services/intelligence-bar/write-gates.js`** (missing registration = trust-boundary breach) and update `server/tests/intelligence-bar-write-gate-contract.test.js`.
  3. Show every commit effect in the preview (recipient, amount, date — no hidden fields) and run the **exact same** eligibility checks in the **exact same order** as the authoritative writer (#6266, #6318 P1).
  4. Never add a write tool to `tech-tools` (tech contexts stay strictly read-only).
  5. Add its case in `server/tests/helpers/ib-button-cases/` (real `/query` → saved card → `/confirm-action` → rows read back). `intelligence-bar-every-button-db.test.js` fails without one.
  6. Keep card life at 10 minutes unless the tool qualifies for `LONG_TTL_TOOL_NAMES` with a commit-time pin and snapshot test update.

## Adding a new tool / tool module

Template + 5-line route-wiring checklist:
`server/services/intelligence-bar/README.md`. Tool modules export `TOOLS` +
`executeTool`; wire 5 lines into the route file. Don't invent a new
architecture.

Every tool must pass the contract gate (`npm run test:contracts`, runs in
CI against the migrated DB; warnings block):

- **Knex queries** are statically checked against `information_schema` —
  including tables named inside `db.raw(...)` string literals and in-file
  SQL constants. Truly dynamic raw SQL (interpolated/bound table position)
  must declare its tables in `server/contract-tests/overrides/manual-contracts.js`.
- **Smoke execution** calls each tool with schema-valid minimal inputs
  (nil UUID for `format: 'uuid'` params — declare the format on UUID params
  so the probe is typed correctly). Tools that write rows or send anything
  MUST be flagged `sideEffects: true` in manual-contracts.js (or
  `_sideEffects` on the tool) so smoke never fires them.
- **Inline gate metadata must be underscore-prefixed** (`_contracts`,
  `_sideEffects`, `_sonnetBacked`). The route strips `_`-keys via
  `apiToolDefinition` at the single `anthropic.messages.create` call site;
  any other extra key on a tool definition is a 400 from the API and a 500
  for every IB query (prod outage 2026-09-03, `search_ib_history` behind
  `GATE_IB_THREADS` — route suites mock the SDK, so only the
  `admin-intelligence-bar-tool-definitions` suite catches it).
- **Response shape & strict schemas**: return a JSON-serializable, non-empty plain object — never a bare Knex builder or scalar. Keep tool outputs bounded, and encode parameter constraints once in the JSON schema (`type`, `enum`, `required`, `additionalProperties: false`) instead of duplicating tool rules in system prompts or brittle few-shot examples.
- Wrap uncertain tables/columns in try/catch and declare them
  `optionalTables` / `optionalColumns` — don't crash a tool module on one
  bad query (CLAUDE.md rule 6).

Separately from the contract gate, every tool must **declare its data
`scope`** in `server/services/intelligence-bar/action-policy.json` (reads:
`none` / `record` / `scoped` / `broad` / `actor_wide` / `phone_keyed` /
`email_keyed` / `address_keyed`; writes: `none` / `record` / `route_wide`).
This is enforced by the action registry at load time (an unscoped tool is
unreachable) and by the jest suite
`server/tests/intelligence-bar-action-registry.test.js`, not by
`test:contracts`. The route's PII set (`pii-tools.js`) is derived from the
catalog (every non-`none` tool), so classifying a reader is what gets its
telemetry redacted; the reviewed names in that file are never `none`.
Classify from what the executor returns, not its description; see
`docs/intelligence-bar-read-scope-catalog.md`. Any class other than `none`
must also be added to `SCOPE_SNAPSHOT` in that jest suite.
