---
name: ui-verify
description: Verify rendered Waves UI changes locally or before PR review — render the page, inspect desktop and mobile screenshots, and exercise changed interactions. Not for server-internal changes that do not affect rendered output.
---

# Vision-verify UI changes before review

Tests and a clean build do not prove a UI change looks right. Before tagging
Codex on a UI-touching PR:

## Inputs and tool availability

Identify the changed surfaces, expected behavior, selected checkout,
target environment, and synthetic test account or fixture before starting.
Inspect available browser tools before choosing commands. Use an available
Chrome DevTools or Playwright tool, or the selected checkout's existing
browser-QA script. Do not assume an MCP declaration means a tool is loaded.

If the required browser, safe backend, or fixture is unavailable, continue
independent authorized checks and report the exact missing prerequisite.
Do not claim browser interaction or screenshot review. Installing tools,
enabling integrations, and creating fixtures remain subject to task scope
and existing permissions.

Use only safe fixture/test flows for interactions. Preserve the prohibition
on exercising real customer records or payment flows with live credentials.

## Admin screens: one way to take the picture

```sh
npm run qa:admin-shot -- "/admin/bids?tab=builders" --data <scratchpad>/answers.json --wait "SAMPLE POOLS LLC"
```

It opens the real admin app with a made-up login and saves phone and desktop, light and dark, under `.tmp/admin-shots/<name>/`. It needs no backend. `--data` is a JSON file of made-up answers by API path (`{"/admin/prospects/builders?kind=pool": {...}}`; without `?...` it answers every query). `--click "Button name"` opens a tab or pop-up first and can repeat. `--role technician` shows a technician's view, `--full` the whole page.

- **Never build your own test page for an admin screen** (a `tmp-*.html`, or a component rendered on its own). Without the admin frame it shows the old look: a serif font, gray boxed tabs, black icons. The owner takes that for the old design.
- It gives an error and no picture when the admin look is missing. Fix the cause; never take the picture another way.
- For a step the tool cannot do, write a script that opens the page with `openAdminPage` and checks `adminLookProblems` (`scripts/qa/admin-shell.cjs`) before each picture.
- Look at every picture before you send it. Blue underlined tabs and Roboto are the current look.

## Procedure

1. If the owner attached a reference screenshot or screen recording, open and inspect it first to lock the target layout, spacing, and hierarchy.
2. Run the app in the background and navigate to the changed page with the
   available browser tool or existing QA script. For client-only changes
   use `npm run dev:managed-client` after `worktree:setup` and frontend
   `dev:doctor` (or standalone `dev:client`). Full managed `dev` checks
   the dedicated dev database without migrating; follow `docs/development.md`.
   Codex sessions must never connect to production. Reserve full `npm run dev` for
   server-rendered or backend-dependent pages, against a dev/preview DB.
3. Admin screens: use `qa:admin-shot` (above), which takes every size and theme. Other
   surfaces: screenshot at TWO widths minimum: desktop (~1440) and mobile (390 —
   Virginia and the techs live on phones). With Chrome DevTools, use
   `resize_page` then `take_screenshot` with a distinct `filePath` per width (e.g.
   `<scratchpad>/desktop-1440.png`, `<scratchpad>/mobile-390.png`) —
   without `filePath` the image is attached to the tool response only and
   there is no file to hand to step 6. With another browser tool or script,
   save equivalent artifacts at both widths.
4. Read the screenshots with vision and check, explicitly:
   - Does the rendered result match what the task asked for?
   - Admin pages: check the [current admin contract](../../../docs/design/admin-ui-consistency-contract.md) at 390 × 844 first, then desktop, in light and dark. Use synthetic data.
     - Check one visible title, no introductory copy and a full-width create action above the phone tabs. Switch sections and confirm the correct action appears once.
     - Check [sliders](../../../docs/design/admin-ui-consistency-contract.md#sliders) with short and long labels. Main rows fill the phone width (16px, 3px active underline). Center short subrows (14px, 2px underline). No icons, picker or More menu. Swipe each overflow row to both ends independently. Check deep links, focus, resize and page width.
     - Check one full-width action, two equal actions and three or more in one swipe row. Inspect yellow/navy hover and pressed contrast, quiet exits, confirmations and the fully visible safety, payment and answer grids.
     - Check empty search shows the Waves face, a gray "Search" and an accessible name. Confirm any Filters disclosure preserves the query through clear. Verify yellow mic and light blue recording state with simulated input where applicable.
     - Check Roboto, 14px readable text and card corners, 16px inputs and 44px phone targets. Inspect dark overlays and SVGs, bottom clearance, field contrast and 48px field targets. Keep customer Liquid Glass out of admin.
     - Check the three anti-slop rules at the top of the contract: no explanatory text, fewer clicks, no clutter. Look at the screen empty and with a failed load, not only full.
     - Check rows and blocks against rules 14 to 20, then take the five-second test (rule 21). Check [visual polish](../../../docs/design/admin-ui-consistency-contract.md#visual-polish): one thing stands out, spacing groups things, edges line up, and nothing moves while loading.
   - Customer surfaces: glass per `docs/design/customer-doc-style-guide.md`,
     tone per `docs/design/waves-customer-facing-design-brief.md` — do NOT
     apply the admin spec.
   - Nothing else on the page regressed (check the whole viewport, not just
     the changed element).
5. Interact with what you changed (click the button, open the modal, submit
   the form) — a screenshot of initial render misses broken states.
6. For a PR task, put screenshots/findings in the PR description. For a
   local-only task, report local artifact paths and findings. Either way,
   include the **Design choices** list from `waves-design`. When publishing
   evidence, attach the step-3 files natively: `gh pr create
   --attach <file>` on a new PR, `gh pr edit --attach <file>` to update an
   existing PR's description (`gh` ≥ 2.99.0; alt text via
   `--attach './mobile-390.png#Mobile 390'`). Never a local path, a
   base64 blob, or an external image host. If `gh --version` is below
   2.99, write the findings in the PR body as text and say the screenshots
   were reviewed in-session but not attached. Details and limits are in
   waves-ship §4.

## Additional checks

- **Worst-case data check (folded from `break-ui`):** before finishing a UI edit, inspect the surface with realistic extremes — long names/addresses/emails with no spaces, empty/zero-item states, missing optional fields, `99+` or large counts, and `390px` phone width for overflow/clipping — plus error/retry states.
- New `top:0` fixed/sticky headers, bottom bars, or full-screen overlays:
  verify safe-area padding on an iPhone-sized viewport — `viewport-fit=cover`
  is global in the standalone PWA and desktop Chrome emulation does NOT
  reproduce notch/status-bar overlap (see waves-design hard lines).
- When jsdom-only checks aren't enough, a full local stack is workable:
  scratch `createdb` + `migrate:latest` (~10 min), seed an admin
  `technicians` row + a customer, run server with `DATABASE_URL`/`JWT_SECRET`
  + `npm run dev` in `client/`, login via `/api/admin/auth/login` and stash
  `waves_admin_token` in localStorage. Routing trap: admin Customer 360 is a
  PANEL at `/admin/customers?customerId=<id>` — `/admin/customers/<id>`
  lands on `/admin/dashboard` (unknown staff URLs redirect there).
- NEVER verify against a real customer's live record — use the staff
  `adminDraftPreview` path or owner-created test records. On a real
  estimate page, frequency-tab clicks POST selection events even in
  adminPreview: inspect the payload JSON, never click.

## Estimate UIs specifically

Customers see the React page, `client/src/pages/EstimateViewPage.jsx`, by
default (`use_v2_view`, on since 2026-06-26). Verify that one. The
server-rendered page in `server/routes/estimate-public.js` is the fallback for
rows with `use_v2_view=false` and any experiment control group. When specs are
ambiguous, match the existing React estimate rather than asking.

## When this is mandatory

- Any change under `client/src/` that alters rendered output.
- Any server-rendered page change (`estimate-public.js`, prep guides, /pay).
- Email/newsletter template changes: render the HTML and screenshot it.
