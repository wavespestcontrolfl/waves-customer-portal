---
name: waves-design
description: Use for ANY UI work on any portal surface — which style system a file uses, the V2 architecture and flags, palettes and tokens, the alert-fg rule, and which spec document governs the surface.
---

# Waves portal design systems

Authoritative specs (this skill is the map, those are the law):
- `docs/design/DECISIONS.md` — architectural decisions log + full PR history
  through Dec 23, 2026; new entries are one file each in
  `docs/design/decisions/`, never edit old ones (see **2026-12-15** and
  **2026-12-19 Waves Admin V2 unification** entries)
- `docs/design/admin-ui-consistency-contract.md` — the admin contract; its
  **Phone-first standard** section governs every new,
  refreshed or audited `/admin/*` screen
- `client/src/styles/admin-waves.css` + `client/src/styles/admin-dark.css` +
  `client/src/styles/ui-workspace.css` — canonical Waves Admin V2 light & dark tokens
- `docs/design/waves-portal-ui-redesign-spec.md` — historical layout/density
  baseline (monochrome/light-only/radius rules superseded for `/admin/*` on 2026-12-19)
- `docs/design/waves-customer-facing-design-brief.md` — customer-surface tone and
  principles; `docs/design/customer-doc-style-guide.md` holds the sizes, colors
  and components (do NOT apply the admin spec to customer surfaces)

## Anti-slop rules (admin and technician screens)

When the owner says "anti-slop", "AI slop" or "the new admin UI rules", he means these three, then rules 1 to 28 of the [phone-first standard](../../../docs/design/admin-ui-consistency-contract.md#phone-first-standard). Check the screen against each one, not only its colors and font.

### No explanatory text (owner 2026-12-24)

Never put a sentence, subtitle, caption or list of examples under or beside a title, button, switch, row or option. If a label needs explaining, rename the label. The only sentences allowed are errors, warnings, safety information, money owed and confirmation steps. Before showing a screen, delete every other sentence. Never say how something got there, such as "Paired from tip", or show a web address under a name. A picked item comes off with an × in its corner, never a Remove button under it.

### Fewer clicks (owner 2026-12-24)

Get the technician and the office where they need to be in as few clicks as possible. This is about clicks to get somewhere (owner 2026-12-28): a link opens the item itself, not a list or a page on the way to it; one step leads to the next; closing something returns people to where they were. Drop-downs and closed sections are not what it means: leave the ones a screen has. If you find one on a screen you are changing, fix it. Clicks that stay: opening a record, switching sections, filters, loading more of a long list, and confirming something that contacts a customer, moves money or deletes. Before showing a screen, count the clicks for its main job. A change never adds one.

### No clutter (owner 2026-12-26)

Show no row of zeros: leave counts out until there is something to count. Keep the status dots (owner 2026-12-26): a tag is a dot and a word. Put no box around plain words; a problem is red words. Say a failure once, in one red line with Retry, never "Unavailable" under every number. Name a problem the way staff say it: "Lakewood Ranch is not signed in to Google", never "No GBP credentials for location: bradenton". Shorter words must still be true: check what the code does before you shorten a warning. Keep zeros that answer a question someone asked, such as $0.00 owed, and never show a failed or missing number as zero.

Writing or changing the words on a screen: load `better-microcopy`. It checks each button, question and error against what the code does.

All three rules cover mockups and any screen you change. Customer-facing pages have their own "No clutter" rule at the top of `docs/design/customer-doc-style-guide.md`.

## List the design choices nobody asked for (every surface, owner 2026-12-27)

While you build or mock up any screen change (admin, technician or customer), keep a running list of the look, wording, layout and behavior choices you made that nobody asked for. Before sending it, search `docs/design/decisions/` for the screen and the part, and leave out what a rule or decision already covers. Put it in your final reply and in the PR body under **Design choices**, so Adam can answer by number from his phone:

> 1. Rain starts off. Or: starts on; remembers last.

- At most five, one line each, most likely to change first. Name only options you really weighed. If there are none, write "None".
- **Customer pages wait.** Send Adam the list with the screenshots and do not merge until he answers. If the list is "None", merge as usual. Staff screens merge when clean, and the list goes out with the screenshots.
- The list never replaces a yes. A new look, icon, pill, menu or control still needs Adam's yes before it is built.
- When Adam changes a choice, fix the screen. If the answer applies beyond that screen, add it to `docs/design/decisions/`.

## The two style systems (never mix in one component)

**Tier 1 V2 (now-default admin — Waves Admin V2)** — `import { Button, Badge, Card, UiSurface, ... }
from 'components/ui'`. The primitives are listed in `client/src/components/ui/index.js`. Wrap them in
`<UiSurface density="comfortable|compact|touch">` so labels, badges, tables,
and controls stay at the 14px readability floor and 44–48px touch targets.
Styling comes from semantic Waves Admin CSS variables in `admin-waves.css` and
`admin-dark.css` (`--surface-*`, `--border-*`, `--text-*`, `--waves-navy`,
`--waves-ocean`, `--waves-ice`, `--waves-gold` / `--waves-gold-ink`) scoped to
`.admin-shell-v2` and `html.admin-app[data-admin-theme="dark"]`.
Tailwind keeps `darkMode: false` (never write Tailwind `dark:` utilities — they
compile to nothing; use semantic CSS tokens and `admin-waves.css` classes).
Weights 400/500/600/700 are allowed for meaningful hierarchy. Reference page at
`/admin/_design-system` (admin logins only; excluded from robots.txt).

**Legacy / V1 / Tier 2** — inline styles + the `D` dark palette:

```js
const D = {
  bg: '#0f1923', card: '#1e293b', border: '#334155',
  teal: '#0ea5e9', green: '#10b981', amber: '#f59e0b',
  red: '#ef4444', purple: '#a855f7',
  text: '#e2e8f0', muted: '#94a3b8', white: '#fff'
};
```

Fonts: DM Sans (body), JetBrains Mono (numbers/code), Montserrat (tech
portal headings).

Keep legacy styling during unrelated fixes. Use the current admin contract for a planned refresh.

## Admin V2 architecture (shipped, default for everyone)

The Tier 1 V2 redesign for Dashboard, Dispatch, Customers + Detail,
Estimates + `/new`, Communications, and the admin shell is the default. The
V1 page components, the per-flag gates (`DashboardGate` / `DispatchGate` /
`CustomersGate` / `EstimatesGate` / `CommunicationsGate` /
`AdminLayoutGate`), and the V1-only `MobileAdminShell` were deleted.
`/admin/dashboard|customers|estimates|communications` route directly to
`*PageV2`; `/admin/dispatch` is `AdminDispatchPage` (Board tab +
DispatchPageV2 under tabs); `/admin/schedule` redirects to
`/admin/dispatch?tab=schedule`. The admin shell is `AdminLayoutV2`.

`KnowledgeHubPage.jsx` and its `pages/admin/knowledge/*` and
`pages/admin/knowledge-base/*` slices are Tier 1 as
well (Tailwind + `components/ui`, spec §5.7) — review a Knowledge change as
Tier 1, and never introduce a `D` palette there.

**Retained V1 modules (named-export only, no V1 page route):**
`SchedulePage.jsx` and `EstimatePage.jsx` are shared-utility modules — they export constants
and sub-components consumed by V2 (`CompletionPanel` / `RescheduleModal` /
`EditServiceModal` / `ProtocolPanel` / `MONTH_NAMES` / `STATUS_CONFIG` / `PIPELINE_FILTERS` /
`DECLINE_REASONS` / `classifyEstimate` / `getUrgencyIndicator` /
`detectCompetitor` / `PRODUCT_DESCRIPTIONS` / `TRACK_SAFETY_RULES` / `stripLegacyBoilerplate`).
(`CommunicationsPage.jsx` and `CustomersPage.jsx` were retired after moving `ALL_NUMBERS` / `REPLY_LINE_NUMBERS` / `NUMBER_LABEL_MAP` to `constants/phoneNumbers.js`; the Customers Map and AI Advisor views were removed 2026-12-21.)
AGENTS.md points here for this inventory, but it is NOT exhaustive —
`SchedulePage.jsx` also exports `completionResumeOwed`/`…Key`/`…Error`,
`ZoneMarkingStep` and `StationMarkingStep`, and `EstimatePage.jsx` exports
`declinePayload`, all consumed by V2. Grep for real importers before
calling any export here dead. The
`export default function ...Page()` component is gone from each — do not
resurrect it, and do not delete these files as "dead code".

## Rules for Tier 1 V2 work (updated 2026-12-23)

- Visual-refresh PRs are **strict 1:1** on data, endpoints, metrics, and
  behavior. Content changes and visual changes never share a PR. One
  exception: a phone-first standard pass on one section (contract rules 2
  to 9 and 14 to 20) is a single change and ships as one PR.
- **Phone layout:** Follow the [header](../../../docs/design/admin-ui-consistency-contract.md#header-placement), [slider](../../../docs/design/admin-ui-consistency-contract.md#sliders) and [search and dictation](../../../docs/design/admin-ui-consistency-contract.md#search-and-dictation) rules. Use a single visible title and put creation above tabs. Use text-only section rows, distinct from action buttons. Prefer the shared search, filter and mic controls. Apply the contract's [visual polish](../../../docs/design/admin-ui-consistency-contract.md#visual-polish) rules, and its regression checks when migrating files.
- **Waves Admin V2 palette across all new and refreshed `/admin/*` screens:**
  - Use `components/ui` primitives inside `<UiSurface density="comfortable">` (or `touch` for field-heavy panels) and semantic tokens from `admin-waves.css` (`--waves-navy`, `--waves-ocean`, `--waves-ice`, `--surface-*`, `--text-*`, `--border-*`).
  - Use **Waves blues** for navigation, active selections, progress fills, and section emphasis; `14px` rounded cards (`Card` / `ui-card`).
  - **Waves yellow (`#FFD700`) with dark-blue (`#04395E`) text** is the one look for every action button (`Button variant="primary"`); a screen may show several. Back and Cancel use `variant="ghost"`. What closes a pop-up or an open box is an X, `CloseButton` or `DialogHeader onClose`, never the word Close (owner 2026-12-26, `check:domain-rules` blocks it). A destructive action is `ghost` plus a confirm step whose yellow button names the action. `secondary` and `danger` are retired on admin screens (phone-first standard, owner 2026-12-19).
  - **No hardcoded light hexes** (`bg-[#F4F4F5]`, `text-[#111827]`, inline `color: '#...'`) and **no dark-unsafe SVG fills/strokes** (`fill-zinc-900`, `stroke="#e4e4e7"`) — use `currentColor` and CSS variables so light & dark mode both pass AA contrast (`admin-waves-theme-guard.test.js`).
  - Keep Dec 1 restraints: clean hierarchy, no pill clutter, no decorative icons/emojis, `alert-fg` (red) reserved strictly for genuine alerts/warnings.
  - **Shared `.tech-field` surfaces** (Today, Field Protocols, Win Card): preserve high-contrast outdoor legibility (`--tf-*` / `--tfx-*`, near-black safety/mix ink in light mode, crisp white in dark mode), and 48px touch targets. Technicians see customer prices on their own visits (owner 2026-12-23); product costs, margins, job costs and revenue stay with the owner.
  - **Legacy bug-fix rule:** small bug fixes on untouched legacy/older screens keep that screen's existing style (no drive-by full restyles inside unrelated bug-fix PRs).

**Exception — Customers V2 status indicators (`/admin/customers` Directory
+ Customer 360):** colored decoration is intentional on the customers
surface for at-a-glance triage. Specifically allowed:
- **Health score** (HealthDot, HealthCircle, "Score: NN/100" label): green
  `#10B981` (≥70), amber `#F59E0B` (40–69), red `#C8312F` (<40).
- **Tier badge** (Customer 360): metal-coded — Platinum `#E5E7EB`, Gold
  `#D4A017`, Silver `#9CA3AF`, Bronze `#A16207`.
- **Stage badge** (Customer 360): green `#10B981` for
  `active_customer`/`won`; red `#C8312F` for everything else.

**Exception — Autopilot (`AutonomousContentReviewPage.jsx` +
`pages/admin/autonomous-content/*`):** the forest-green hero, kelly-green
tabs and buttons, green positive tags and cream page background are
owner-directed brand theming (#2021, 2026-06-22). Keep them. The 14px
floor still applies there.

Other new and refreshed admin surfaces follow the unified Waves Admin V2 rules above (`DECISIONS.md` 2026-12-19).

## Feature flags

`useFeatureFlag('<key>')` from `client/src/hooks/useFeatureFlag.js`.
DB-backed via `user_feature_flags`, session-cached in memory, fails closed
(returns `false` if the API is unreachable). No localStorage persistence,
no percentage rollouts, no environment variants — the schema is
intentionally minimal. The retired V2 keys (`dashboard-v2`, `dispatch-v2`,
`customers-v2`, `estimates-v2`, `comms-v2`, `mobile-shell-v2`,
`admin-shell-v2`) are no longer read by the client; stale rows are inert.

## Customer surfaces are GLASS

Customer-facing pages (portal PWA, newsletter email chrome + every landing
page reached from it, and ALL secondary customer pages, React or
server-rendered) use the glass token system — frosted cards, gold action
bars — via `GLASS_THEME` (email-template.js) / `useGlassSurface`
(glass-engine). Canonical ink navy is `#04395E` (never remap it), and the
font stack under `html[data-glass-theme]` is the clean system stack — no
Anton / Luckiest Guy / Baloo there. Full decisions:
`docs/design/DECISIONS.md` (2026-07-17 entries) + the customer design brief.

## Hard lines (both systems)

- 14px minimum for readable text (Virginia uses this 8 hours a day).
  POLICY on customer surfaces: PRIMARY PROSE paragraphs are 16px
  (`FS.bodyLg`, owner D1 2026-09-05); `FS.body` 14 stays correct for meta
  rows, table cells, buttons, eyebrows and fine print — so flag a primary
  or running-prose paragraph at 14px, and any off-scale size (a
  split-the-difference 15px is not a token), not every 14px string. One
  owner-approved exception: the lawn estimate's 15px season descriptions
  (`docs/design/DECISIONS.md`, 2026-09-05 lawn seasons entry). The
  scale is `docs/design/customer-doc-style-guide.md` +
  `client/src/theme-doc.js`. New portal and billing cards are where this
  keeps slipping. And no raw emoji in JSX source (including comments —
  use icon components). The mechanical gate (`npm run check:portal-brand`,
  runs in Railway prebuild — one violation kills EVERY build) looks for
  font sizes under the 14 floor and does not catch every form of them; its
  exact coverage lives in `scripts/check-portal-brand.js`, not here. It is
  necessary but not sufficient: 14px is legal by design, so it cannot judge
  the primary-prose rule above, and a pass is NOT proof of compliance.
- Never apply customer-facing marketing/Liquid Glass styling (Luckiest Guy /
  Baloo 2 / frosted customer cards / mascot banners) inside `/admin/*` — staff
  admin uses Waves Admin V2 (`admin-waves.css`), not customer Liquid Glass.
- **iOS PWA safe areas:** `viewport-fit=cover` is global in the standalone
  PWA, so ANY new `top:0` fixed/sticky header or full-screen overlay (admin,
  customer, or tech) must pad with
  `calc(<base> + env(safe-area-inset-top, 0px))` — fixed bottom bars use
  `safe-area-inset-bottom` — or it sits under the status bar. Panels use
  `h-full`, never `h-screen`/`100vh`. None of this reproduces in desktop
  Chrome emulation.
- Company name in written copy is "Waves Pest Control" — never
  "Waves Lawn & Pest". The mascot LOGO artwork carrying the old name is
  CURRENT and intentional; never flag or swap the asset.
- Before requesting review on any UI-touching PR, run the **ui-verify
  skill** (render, screenshot, compare against the spec).

Full per-PR detail (endpoints touched, subcomponents shipped, alert-fg
rules per page): `docs/design/DECISIONS.md`, then `docs/design/decisions/`.
