# What's true now

Read this whole page before you plan, build, review or ask Adam anything. It lists what is retired, what replaced it, and the newest rulings agents get wrong. If a finding, an old doc or a code comment disagrees with this page, open the source in the last column.

**How to use it**

- Something retired here is not a bug, not a gap and not a question for Adam. Code kept for old records is meant to stay.
- **Gates:** the repo shows what a gate does, never whether it is on. Look in Settings > Features, or say "check production". Do not guess.
- Not listed does not mean live. Search `docs/design/decisions/` (newest first), then the top comment of the file you are about to change.
- `docs/archive/` holds old audits and finished plans. They say what was true then: never plan, build or report from them.
- **Keep it true:** a PR that retires, replaces or brings something back changes its line here. A line needs a source and a date. Take a line out when nothing in the code or docs can mislead anyone about it any more. Keep the page under 12 KB.

Every line was checked against `main` on 2026-12-28.

## Money

| True now | Since | Source |
| --- | --- | --- |
| Estimate deposits are retired. No new deposit is ever asked for or charged. Code that credits, refunds or restores old ones stays. | 2026-08-10 | `server/services/estimate-deposits.js` |
| The four public deposit routes only answer "no deposit is required". They must keep answering. | 2026-08-10 | `server/routes/estimate-slots-public.js` |
| Stripe only. Square is retired. | | `CLAUDE.md` rule 8 |
| Only credit cards carry the card fee. A missed fee is never charged later. | 2026-06-19 | `.claude/skills/waves-billing/SKILL.md` |
| The Ledger is off every menu. Taxes does that work. Address, code and records stay. | 2026-12-23 | `docs/design/decisions/2026-12-23-ledger-off-the-menu.md` |
| Costs and EBITDA come from the booked expenses. The six typed monthly costs are gone. | 2026-12-28 | `docs/design/decisions/2026-12-28-costs-come-from-the-books.md` |
| The monthly score bonus and the stay bonus for technicians are retired. Their gates stay off. | 2026-11-27 | `server/services/gate-list.js` |

## Prices and what is sold

Retired for sale means nobody new is offered it. Whoever has one on a sent quote or a booked visit keeps it, at its price. Prices themselves: `pricing-config` skill.

| True now | Since | Source |
| --- | --- | --- |
| The full list of services no longer sold is `REMOVED_SERVICES` and `RETIRED_SALE_SERVICE_KEYS`. Check there, not a doc. | 2026-12-28 | `server/services/pricing-engine/retired-sale-catalog.js` |
| Lawn plans are sold at 9 or 12 visits a year. 4 and 6 are retired. | 2026-09-24 | `server/services/pricing-engine/constants.js` |
| A quote shows every visit count we sell, with or without pest: lawn 9, 12; shrubs 4, 6; pest 4, 6, 12; mosquito 9, 12. The customer portal offers shrubs 4 and 6 too; the phone agent names both, no price. Shrub 9, 12 and Light are retired. | 2026-12-30 | `docs/design/decisions/2026-12-30-a-quote-shows-every-visit-count.md` |
| A home buys one Cockroach Treatment for any roach. German Roach Cleanout is not sold to homes. | 2026-12-27 | `docs/design/decisions/2026-12-27-one-cockroach-treatment.md` |
| Termite Trenching is sold. It came off the list and went back on the same day. Termite Liquid Treatment stays off. | 2026-12-28 | `docs/design/decisions/2026-12-28-termite-trenching-back-on-sale.md` |
| Termite stations are Trelona. HexPro is not a backup, whatever a 2026-12-28 page says. A quote that says Advance still gets Advance. | 2026-12-29 | `docs/design/decisions/2026-12-29-hexpro-is-not-a-backup.md` |
| Rodent jobs are single services put together on one estimate, never packages. | 2026-12-28 | `docs/design/decisions/2026-12-28-each-rodent-job-is-one-service.md` |
| Waves does no lawn top dressing and no dethatching. | 2026-12-26 | PR #11393 |
| Wildlife trapping is not sold for now. Those calls are referred out. | 2026-12-28 | `docs/design/decisions/2026-12-28-wildlife-trapping-saved-for-later.md` |
| Lawn does get the WaveGuard discount. The old "lawn is not discountable" rule is dead. | 2026-07-28 | `.claude/skills/pricing-config/SKILL.md` |
| Below-margin floors are off outside lawn. Report the margin; do not flag it as a bug. | 2026-07-17 | `.claude/skills/pricing-config/SKILL.md` |
| The furthest north served is Palmetto, Parrish and Duette. South Hillsborough is out. | 2026-12-17 | PR #9559 |

## Schedule and field work

| True now | Since | Source |
| --- | --- | --- |
| The tech portal (`/tech/*`) is deprecated. New field screens go in `/admin/*`, for the office and technicians together. | 2026-10-02 | `CLAUDE.md` |
| The Today page and the field social post are gone. Schedule is the technician's day. | 2026-12-25 | `docs/design/decisions/2026-12-25-today-is-gone.md` |
| New grouped visits are retired. Old ones can still be split. | 2026-10-22 | `server/routes/admin-visits.js` |
| Fill Open Hours and the Schedule Resources tab are gone. | 2026-12-24 | `docs/design/decisions/2026-12-24-fill-open-hours-removed.md`, `docs/design/decisions/2026-12-24-no-resources-tab.md` |
| On a phone, Schedule shows one day. Week, Month and List are on the computer only. | 2026-12-24 | `docs/design/decisions/2026-12-24-phone-schedule-is-day-only.md` |
| Every service uses the same Complete service sheet. | 2026-12-27 | `docs/design/decisions/2026-12-27-one-complete-service-sheet.md` |
| The full form has no Targets and no Areas treated boxes. Its report takes targets from the product label. | 2026-12-29 | `docs/design/decisions/2026-12-29-no-targets-or-areas-treated-on-the-full-form.md` |
| The lawn Complete sheets show no fertilizer ban warning. The plan still blocks a banned product. | 2026-12-29 | `docs/design/decisions/2026-12-29-no-fertilizer-ban-warning-on-the-lawn-sheet.md` |
| Technicians see prices on their own visits, the plan rate included. That is not a leak. | 2026-12-23 | `docs/design/decisions/2026-12-23-technicians-see-visit-prices.md` |
| Splitting technicians by service line is built but not used. | 2026-12-04 | `docs/visit-hold-and-tech-split-states.md` |

## Reports and reviews

| True now | Since | Source |
| --- | --- | --- |
| The pest pressure score is gone everywhere. The technician's activity rating stays. | 2026-12-24 | `docs/design/decisions/2026-12-24-pest-pressure-removed.md` |
| Lawn and tree and shrub reports carry no scores. | 2026-12-23 | PRs #10627, #10649 |
| The 1 to 10 rating is retired. The review link goes straight to Google. | 2026-09-29 | `server/routes/review-public.js` |
| Review requests go by text only, never by email. | 2026-12-21 | PR #10104 |
| The yearly review ask is gone. | 2026-12-14 | PR #9400 |

## Messages, calls and alerts

| True now | Since | Source |
| --- | --- | --- |
| The Alerts page and the Needs you tab are gone. That work is in Notifications (the bell). | 2026-12-24 | `docs/design/decisions/2026-12-24-alerts-page-retired.md`, `docs/design/decisions/2026-12-23-needs-you-tab-removed.md` |
| A promise Waves made has a due date and stays open until done, not needed (with a reason) or moved, with no 30-day expiry. A promised visit is done when the visit is. Only Adam clears money, damage or a complaint. | 2026-12-30 | `docs/design/decisions/2026-12-30-what-clears-a-promise.md` |
| Calls are one list by time. Calls to return are tagged in it and have their own filter, not a section on top. | 2026-12-29 | `docs/design/decisions/2026-12-29-calls-in-the-order-they-came.md` |
| The production AI phone voice is GPT-Live, behind `GATE_VOICE_GPT_LIVE_PRODUCTION`. The old Sandy is retired, and `docs/sandy-voice-agent.md` describes that old one. | 2026-11-29 | `CLAUDE.md` |
| Nobody grades the calls the AI routed. CSR Coach scoring and nightly call research are gone. | 2026-12-28 | `docs/design/decisions/2026-12-28-no-grading-of-routed-calls.md`, `server/services/call-recording-processor.js`, PR #10961 |
| The automatic newsletter, event collecting and new-home mail jobs are retired. A person can still send a newsletter. | 2026-12-15 | `server/services/scheduler.js` |
| Nothing goes to a customer without Adam's yes. There is no automatic win-back for customers who left. | | `CLAUDE.md` |

## Admin screens and AI

| True now | Since | Source |
| --- | --- | --- |
| Quotes is one list of people. There is no separate Leads and Estimates work list to rebuild. | 2026-12-25 | `docs/design/decisions/2026-12-25-quotes-are-one-list-of-people.md` |
| No explaining sentences on admin screens, and no Refresh buttons. | 2026-12-28 | `docs/design/decisions/2026-12-24-no-explanatory-text.md`, `docs/design/decisions/2026-12-28-screens-reload-instead-of-refresh.md` |
| Technicians have the office's Intelligence Bar, also on the glasses, within what the app lets them do. "Field Coach" is gone. | 2026-12-28 | `docs/design/decisions/2026-12-28-one-intelligence-bar-for-technicians.md` |
| A technician can cancel or skip their own visit, change its price and take a payment from the Intelligence Bar. The admins are told each time. | 2026-12-30 | `docs/design/decisions/2026-12-30-technicians-change-their-visit-from-the-bar.md` |
| Agents, Waiting (owner only) is one list: approvals, promises, questions, audits. Wrong taps and staff fixes to what a call saved teach the AI; its fixes are approved there. | 2026-12-30 | `docs/design/decisions/2026-12-30-corrections-teach-the-ai.md` |
| A staff document's draft can be issued from a card in Agents, Waiting, not only on its page. | 2026-12-30 | `docs/design/decisions/2026-12-30-issue-a-staff-document-from-a-card.md` |
| A chat that says "I'll check later" saves the check and its answer in the portal; Adam does not reopen finished chats. | 2026-12-30 | `docs/claude-portal-access.md` |
| Claude's portal key cannot change a staff email, Google sign-in, voice line PIN, hiring, permission switch or vendor password. Only Adam can, on the screen. | 2026-12-30 | `docs/claude-portal-access.md` |
| Send to Claude is gone from the portal. | 2026-12-24 | `docs/design/decisions/2026-12-24-send-to-claude-removed.md` |
| Knowledge base copies of live data and the lawn wiki writer are retired. | 2026-11-29 | PR #8996 |
| Hermes is not in use. Its doors into the portal are removed. The files in `docs/hermes/` are history, apart from the uptime check. | 2026-12-28 | PR #11696 |
| Model choices live in `server/config/models.js`. | 2026-12-28 | `docs/design/decisions/2026-12-28-every-model-moves-to-its-newest-version.md` |
| The automatic Friday SiteOne order is retired and never bought anything. Orders now start on the Order screen. `GATE_FULL_AUTO_INVENTORY` being on does not mean it runs. | 2026-12-22 | PR #10240, `server/services/scheduler.js` |
| Automatic Sticker Mule ordering is gone; it never placed an order. Stickers are bought by hand after the low stock alert, and a delivery receipt still adds them to stock. Claude can still look up past orders. | 2026-12-30 | `docs/gates-and-env.md` |
| The paid nightly fill-in of old homes' property details is gone. A new home from a phone call is still looked up. | 2026-12-30 | `server/services/call-property-lookup.js` |

## How we work

| True now | Since | Source |
| --- | --- | --- |
| A new gate only when the change can message a customer, move money, change a price, delete data, spend, open a public link page, or carries a named risk. Everything else ships live. | 2026-11-05 | `.claude/skills/waves-ship/SKILL.md` §6 |
| Full tests and the Codex review must pass on a PR's last commit before a merge. | 2026-12-23 | `docs/merge-lock.md` |
| `docs/design/DECISIONS.md` is closed. A new decision gets its own file. | 2026-12-23 | `docs/design/decisions/README.md` |

## Where each area's current rules live

| Area | Read |
| --- | --- |
| Billing | `waves-billing` skill, `AGENTS.md` P0 list, `docs/annual-prepay-term-states.md` |
| Pricing | `pricing-config` skill, `docs/pricing/POLICY.md` |
| Scheduling | `docs/visit-hold-and-tech-split-states.md`, `docs/scheduling-days-off.md`, `docs/lock-order.md` |
| Lawn, tree and pest protocols | `server/config/protocols.json`, `docs/qa/tree-shrub-field-guide.md` |
| Admin screens | `docs/design/admin-ui-consistency-contract.md`, `docs/admin-sidebar-navigation.md` |
| Customer pages | `docs/design/waves-customer-facing-design-brief.md`, `docs/public-route-contracts.md` (search it, never read it whole) |
| Alerts | `docs/admin-notifications.md` |
| Gates | `docs/gate-index.md`, `docs/gates-and-env.md` (search by name, never read them whole) |
| Audit findings | `docs/sweep-notes.md` |
