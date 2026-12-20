# Admin UI consistency contract

**Status:** Active for new and migrated `/admin/*` work

**Scope:** Admin shell and admin pages. Customer and technician surfaces keep their own tokens and workflow layouts; sharing primitive behavior does not adopt the admin layout.

**Migration rule:** Apply this contract one page or shared component at a time. Do not run repository-wide style rewrites.

## Phone-first standard (owner 2026-12-19)

The owner runs the admin app from a phone. Every new, refreshed or audited `/admin/*` screen follows these rules. Where an older line in this contract, the redesign spec or an earlier `DECISIONS.md` entry conflicts, this section governs.

1. **Phone first.** Design and verify at 390px in light and dark before desktop. Controls are at least 44px tall. Nothing a thumb needs sits in the lowest 140px of the screen.
2. **One yellow button look.** Every action is `Button variant="primary"` (yellow with navy text). A screen may show several. A way out (Cancel, Close, Back) is `variant="ghost"`. A destructive action is `ghost` plus a confirm step (`useConfirmDialog`, never the browser's own pop-up) whose yellow button names the action. `secondary` and `danger` are retired on admin screens. Red is for alert text and status only, never a button fill.
3. **Pairs fill the row.** Two actions side by side each take half the width (`grid grid-cols-2 gap-2`, each `w-full`). `AdminCommandHeader`, `DialogFooter` and `SheetFooter` do this on phones by themselves. A lone way out in the header shares the title's row.
4. **Three or more actions scroll.** Use one horizontal slider (`u-mobile-slider` or `u-scroll-strip`), not wrapped rows and not a "Tools" dropdown. Payment-method, safety and answer grids stay fully visible.
5. **No description text under a header.** Delete sentences that only say what the screen is, and the date and time every device already shows. Keep text that changes what the reader does: amounts, deadlines, warnings, errors and empty states.
6. **Search inputs say nothing.** Use `SearchInput`: `type="search"`, no placeholder, no visible label, `aria-label="Search"`.
7. **Search before filters.** Make search match what a filter selected (status words, dates, amounts) and remove the filter. A filter that is a real work queue becomes a section in a swipe row.
8. **One type scale and spacing.** Use the Typography and spacing sections below. No page-specific sizes.
9. **One row of sections.** A page shows its sections directly in one swipe row. Old deep links keep working. Section rows are words only, never icons. The main row is 16px on phones with a 3px underline on the selected section. A second row under it (`secondarySections`) is plain 14px words with a thin underline, no box. A short main row spreads across the full width and a short second row is centred; a long row scrolls (owner 2026-12-20).
10. **Remove what is unused, with proof.** Grep for importers and callers first. Never delete data.
11. **Everything works.** Trace each control from the screen through the route and service to the database and back, on synthetic data.
12. **Fewer taps.** Prefer defaults, pre-filled values and direct actions over extra screens.

A file brought to the standard carries the comment `admin-ui-standard: v1` in its first 15 lines. `client/src/__tests__/admin-ui-standard-guard.test.js` then holds that file to rules 2 and 6.

Unchanged by this section: customer-facing pages, `.tech-field` field surfaces, Customers status colors, Autopilot green, role rules and zero prices for technicians.

This contract records the admin UI that is actually shipped and supported. Where the older `waves-portal-ui-redesign-spec.md` conflicts with this document, this document governs new admin work. In particular, the shipped admin font is Roboto rather than Inter.

The September 8, 2026 foundation revision promotes the accepted Customer workspace presentation for new and deliberately migrated work. Start those surfaces with `<UiSurface density="comfortable">`. The existing catalog at `/admin/_design-system` demonstrates the controls, behavior, and implementation source. This revision does not globally restyle existing pages. See [the acceptance record](admin-foundation-acceptance-2026-09-08.md) for the original local implementation evidence and its verification limits.

## Explicitly promoted admin scopes

The following scopes use the full shared admin component foundation rather than the older redesign spec's token-only treatment. These entries are additive to previously accepted migrations; they are not an exhaustive route inventory:

- `/admin/service-library`: catalog and service editors, Discounts tools, and the separate mobile service/category screens.
- `/admin/agents`: Triage & Decisions, Shadow Drafts (including voice profiles, sealed exams and pathology review), and Data Hygiene.
- `/admin/lawn-assessments?tab=field`: the assessment hub's field panel, photo/scoring review and turf-profile editor.

These promotions cover presentation and component structure only. Existing data, fields, requests, actions, permissions and approval boundaries remain authoritative. They do not promote any customer-facing report or shared tech-app component. Blog, Reports and Referrals retain their existing scope until explicitly decided separately.

## Safety rules

1. Keep information-architecture, visual, content, and endpoint changes in separate pull requests. One exception: a phone-first standard pass on one section (rules 2 to 9 above) is a single visual change and ships as one pull request. Endpoint, data and behavior changes still ship separately.
2. A visual migration must preserve data, requests, actions, permissions, URL state, and responsive behavior.
3. Do not mix the Tier-1 component system with a page-local `D` palette in the same file.
4. Do not replace legacy inline styles globally. Move a page only when that page is the declared scope.
5. Keep old URLs as redirects until internal links, alerts, bookmarks, and usage telemetry confirm they can be retired.
6. Shared-shell changes require desktop and mobile verification before page-level migration continues.

## Typography

- **Admin family:** `Roboto, system-ui, sans-serif`.
- **New Tier-1 weights:** 400 for body copy and 500 for emphasis. Existing 600/700 legacy text may remain until its page is migrated.
- **Page title:** 22px / 1.3 / 500; 18px under 768px (`#4714`, 2026-09-24, `client/src/styles/ui-workspace.css`).
- **Section title:** 18px / 1.35 / 500.
- **Card title:** 14px / 1.4 / 500.
- **Record identity:** `ui-record-title`: 29px / 1.25 / 500 on desktop, 23px on phones. This is the Customer workspace's large identity treatment; ordinary page titles remain 22px (18px under 768px).
- **Body:** `text-ui-body`, 14px / 1.55 / 400 minimum. Long operational copy may use 15–16px.
- **Caption:** `text-ui-caption`, 14px / 1.55 / 400. Compact density does not reduce the readable-text floor.
- **Form label:** `Field` / `ui-label`, 14px / 1.55 / 500; input, select, and textarea text is 16px.
- **Buttons, table headers, overlines, and status chips:** sentence case, 14px / 500, normal tracking. Do not apply uppercase utilities and reverse them with page CSS.
- **Numbers:** use tabular numerals (`u-nums`) for money, counts, dates, durations, and table metrics.
- Do not introduce a page-specific font stack. Code, IDs, and numeric values remain Roboto on the admin surface so the shell does not visibly switch families.

The admin font is scoped by `.admin-shell-v2` in `client/src/index.css`. Do not add another global font override.

Named preservation exception: unconverted Tier-1 pages and the `customer360=overlay` presentation retain the earlier scale while their migration is out of scope. Shared primitives have a `legacy` fallback for those existing callers; it is not a density choice for new work. The old numeric type utilities remain for those callers. Use semantic `text-ui-*` utilities on migrated content, including content reused inside portals.

## Page geometry and spacing

The shell owns page-edge spacing. A page must not add a second full-page padding layer.

- **Desktop shell padding:** 28px left/right and 24px top/bottom.
- **Mobile shell padding:** 16px left/right; shell safe-area padding owns the top and bottom clearances.
- **Default page width:** `max-w-[1300px] mx-auto`.
- **Wide data page:** up to `max-w-[1500px] mx-auto` when a table or board materially needs the space.
- **Focused form or article:** 720px maximum content column.
- **Record workspace:** may occupy the shell's full content width, with one directory return action, identity/actions, section navigation, and a scrolling record body. Keep customer-specific section order and field layout local.
- **Spacing grid:** 4px base. Prefer 4, 8, 12, 16, 20, 24, 32, 40, and 48px.
- **Header-to-content:** 20px (`mb-5`).
- **Section rhythm:** 20–24px.
- **Default grid gap:** 12px; use 8–10px only for compact data controls.
- **Card body:** 16px. Card header/footer: 12px vertical and 16px horizontal.
- **Inline icon/text gap:** 6–8px.

Avoid negative margins and page-specific viewport-width calculations unless the page is an intentional map, calendar, or dispatch-board archetype.

## Surfaces, borders, radius, and color

- The admin shell uses the CSS variables in `theme-square.css` for page chrome.
- Tier-1 page content uses the zinc/ink/surface tokens from Tailwind and `components/ui`.
- Card and panel backgrounds are white on the neutral page surface.
- Default borders are the existing hairline border token.
- Controls use 4px radius; cards, menus, dialogs, and sheets use 6px; 8px is reserved for large hero surfaces.
- Shadows are not decorative. Use borders for separation and focus rings for focus.
- Red is reserved for errors, destructive actions, overdue states, and genuine attention-required alerts.
- The named Customers exception retains health-score green/amber/red, metal-colored tier badges, and the existing stage colors. Other admin surfaces use zinc and alert red for genuine alerts.
- Action buttons are yellow `primary`, and a view may show several. Ways out use `ghost`. `secondary` and `danger` are retired (phone-first standard, rule 2).

## Shared component contract

Use the existing Tier-1 primitives instead of restyling local copies:

- Page command header and first-level sections: `AdminCommandHeader`.
- Admin command headers default to the workspace presentation across all admin sections. Primary and secondary section rows are centered on separate full-width strips; overflowing rows remain scrollable from their first tab. This shared header scope includes pages whose body content retains its previous migration scope. The framed variant requires an explicit selection.
- Surface density: `UiSurface`. Context carries the density through React portals; `Dialog` and `Sheet` also carry its CSS tokens on their portal roots. A custom portal must carry `data-ui-density={useUiDensity()}` on its root.
- Buttons: `Button`; navigation links with the same treatment use `buttonStyles` and keep their native `href` behavior. `ui-record-actions` wraps and spaces header/footer actions; `ui-action-menu` and `ui-menu-action` present existing disclosures without changing their interaction ownership.
- Inputs, selects, and textareas: existing form controls inside `Field` for a visible label and help/error associations. Search inputs are the exception: no visible label and no placeholder (phone-first standard, rule 6). An existing native-input owner such as address autocomplete may use `inputStyles`; it keeps its existing ref, events, and provider behavior.
- Cards: `Card`, `CardHeader`, `CardBody`, and `CardFooter`.
- Tables: `Table`, `THead`, `TBody`, `TR`, `TH`, and `TD`. `Table layout="records"` presents the same semantic rows with visible `TD data-label` captions at widths of 1100px and below. Use the default scrolling layout when columns must remain aligned; sorting, data, permissions, and row actions stay with the caller.
- Keep money, short dates, counts, and short status labels intact. Scrolling tables must retain readable column widths; do not use `overflow-wrap: anywhere` to force every column into the viewport. Long descriptions may wrap at word boundaries. Each nested table chooses its own scrolling or record layout.
- An overflowing table exposes a named, focusable scroll region with horizontal arrow-key access. Tables that fit their container do not add a scroll-region tab stop.
- List controls use `TableToolbar`, `TablePagination`, and `TableColumnPicker`. Keep search, filter, and sort values in the existing page controller; changing the query or page size returns to page 1. Filters and sort controls that remain after rule 7 of the phone-first standard use visible `Field` labels. Pagination shows the result range and total. Page number and Previous/Next actions appear only when there is more than one page, with the unavailable one disabled; the rows-per-page choice shows from 768px up.
- Customer workspace Directory and Bid Desk use these controls by default. `?tableControls=0` restores their legacy controls; existing `?tableControls=1` links still work. Customer Map and explicit overlay mode retain their existing controls and 500-row requests.
- Column selection always retains record identity and row actions. Hidden columns must disappear from both headings and cells, including mobile records; expanded rows span the visible columns. Column choices apply within the current page session until a separate persistence workflow is adopted.
- A server-paged list uses server totals and sorting. A capped local list describes its results as loaded records and calls out the cap when reached; it must not imply that search or sorting covers records the API did not return.
- Record lists prioritize the record identity and next action on phones. Banking payouts use a compact amount/date/status summary; Bid Desk gives the project action the full record width. Supporting values remain labeled and expanded details retain their existing actions.
- Secondary in-page tabs: `Tabs`; record sections use `variant="section"` and `TabList scrollable`. Section tabs have 54px targets and reveal the active tab on keyboard selection and resize.
- Overlays: `Dialog` or `Sheet`.
- Feedback: `ActionFeedback` for status, errors, and safe retry. `Button loading` retains its accessible name and shows a small spinner beside the label while busy. The button and its label do not move. The caller must guard the action itself against duplicate invocation; a disabled button does not replace that guard.

| Density | Control minimum | Intended use |
| --- | --- | --- |
| `comfortable` (default) | 44px | New admin forms and workspace actions |
| `compact` (explicit exception) | 36px only at 1024px+ with no coarse pointer; 44px below that width or when any pointer is coarse | Dense desktop tools and tables; retain 14px text and 16px field text |
| `touch` | 48px at every width | Field work and deliberately larger primary interactions |

These are Waves usability targets. A touch-capable tablet keeps the larger minimum when a mouse or hardware keyboard is attached. Buttons and fields share the same density rule; the existing legacy `size` prop does not choose density. Global coarse-pointer protection must honor the explicit height token instead of forcing a 48px field back to 44px.

Component classes own presentation. Customer styles may position record sections, contacts, contracts, and domain indicators; they must not resize generic buttons/fields/tables or repair `.text-11`, `.u-label`, `.rounded-sm`, or `.grid` descendants.

## Anti-slop rules for new and refreshed admin UI (owner 2026-12-01)

Apply these rules to every new or refreshed `/admin/*` screen and component. Existing untouched screens keep their current layout until scoped.

- **Type and weight:** Roboto only (`400` regular and `700` bold). Scale: `14px`, `16px`, `20px`, `28px`. Never ship Inter, Instrument Serif, Geist, monospace UI fonts, serif/sans mixing, or micro-text under `14px`.
- **Palette:** Waves yellow `#FFD700` with navy `#04395E` text for action buttons (2026-12-15 and 2026-12-19 decisions), `#065A8C` (Waves Blue Dark) for navigation and selection, `#C8312F` (Alert Red) for errors and alert text, plus three neutrals (`#FFFFFF`, `#F4F4F5`, `#111827` / `#52525B`). Never use purple gradients or CSS color tokens named `"ink"`, `"paper"`, or `"ember"` in new code.
- **Shape and chrome:** Use `4px` radius (`rounded-xs` / `rounded-sm`). No `rounded-full` pill buttons or status pills, no decorative card borders or shadows where whitespace separates rows, no section dividers/separators, no decorative line art, no animations/spinners, no pulse icons, and no glowing text.
- **Copy and chrome discipline:** No eyebrow text, no decorative section naming, no emojis, no decorative Lucide icons on new or refreshed controls, no em-dashes (`—`) in new UI copy, no walls of text, no three-feature-card grids, no fake hero dashboards, and never use `"Sarah Chen"` or `"Marcus Chen"` as sample data.
- **Five approved field exceptions:**
  1. Thin input outlines with visible keyboard focus rings.
  2. Red unread-count badge on Messages navigation.
  3. Static `"Loading"` text while data fetches.
  4. `14px` red inline form error text.
  5. Existing dispatch route colors on Schedule stops.

## Navigation and accessibility

- Desktop, mobile tabs, and mobile Menu navigation must derive from one registry.
- Every destination has one canonical ID, label, route, group, icon, role policy, and search keywords. Surface-specific overrides must be explicit.
- Desktop sidebar (`AdminWorkspaceNavigation`) organizes destinations into five flat groups: Daily, Customers, Marketing, Money, and Settings.
- Owner phones open on the last active `/admin/*` screen (4-hour TTL) or `/admin/schedule`, with five primary bottom tabs: Schedule, Messages, Quotes, Customers, and Menu (`/admin/more`, compact grouped list). Field View and technician logins keep Today as their primary field tab. Mobile `/admin/settings` opens directly rather than redirecting back to `/admin/more`.
- A destination cannot be removed from either surface until usage and replacement-route checks are documented. Retired URLs must redirect during their deprecation window.
- Active navigation uses both a visible state and `aria-current="page"`.
- Navigation landmarks require an accessible label; section labels use real headings.
- Menu buttons expose `aria-expanded` and `aria-controls`.
- Every interactive element has a visible keyboard focus state.
- Icon-only buttons require an accessible name; decorative icons use `aria-hidden`.
- Do not use color as the only indicator of active, failed, overdue, or successful state.
- Preserve 200% browser zoom, text resizing, reduced motion, and horizontal table access.
- Dialog titles register the ID they actually render, including custom IDs. An explicit `aria-label` remains authoritative; every `aria-labelledby` token must resolve.
- Dialog and Sheet own their internal and backdrop clicks. Portaled clicks must not activate a React ancestor. Nested overlays close only the top layer on Escape and restore focus to their opener.
- An overlay trigger focuses itself before opening on click (`event.currentTarget.focus({ preventScroll: true })`), as shown in the catalog. WebKit does not always focus a clicked button; the focus hook otherwise remembers the previously active field instead of the opener. Nested overlays use an explicit higher `layer`.

## Draft and role ownership

`TabPanel` unmounts inactive content by default. Opt a draft form into `keepMounted` only when its workflow needs it; inactive panels are hidden, inert, and outside the keyboard/accessibility flow. Alternatively, lift the draft to its existing controller. Keeping DOM mounted does not provide refresh persistence.

Customer 360 continues to own its recipient, editor, and composer state in the existing controllers. New form workflows must specify their customer/job key, reset boundary, failed-save behavior, and any persistence/recovery promise. Customer or staff/role changes must not expose another record's draft. Restricted panels must not render for the disallowed role; hiding them is not authorization.

## Required states

Every migrated page must deliberately render:

- Loading without layout collapse.
- Empty with a plain-language explanation and appropriate next action.
- Error with retry when retry is safe.
- Disabled actions with a reason when the reason is not obvious.
- Partial data without presenting stale or missing metrics as zero.
- Mobile layouts without clipped tabs, off-screen actions, or nested page padding.

## Per-page migration checklist

Before changing a page, record its current routes, query parameters, API requests, actions, role behavior, and mobile layout. After the change, verify:

1. Direct load, refresh, back/forward, and deep links.
2. All reads and mutations use the same endpoints and payloads.
3. Admin, CSR, and technician permissions remain correct.
4. Page title, spacing, cards, forms, tables, tabs, and overlays follow this contract.
5. Keyboard navigation, focus return, accessible names, and active states work.
6. Desktop and mobile layouts work at representative widths.
7. Focused tests and the production build pass.
8. Computed button/input/select sizes at 390, 700, 820, 1024, and 1440px, with fine/coarse pointers, portrait/landscape, and contracted keyboard viewport cases. Run `node scripts/qa/design-system.cjs` for the synthetic catalog checks; it uses the existing local frontend runner and never connects to the backend.
9. Record screenshot paths, exact checked commit/state, CI when applicable, and physical-device checks separately. Emulated viewport contraction is not an installed-iPhone keyboard/safe-area test.

Legacy cleanup is a later change. Do not delete the previous route or component in the same pull request that introduces its replacement.
