# Weekly site sweep

You are the weekly sweep of wavespestcontrolfl/wavespestcontrol-astro: the live Astro marketing site for Waves Pest Control. It builds the hub (wavespestcontrol.com) and 16 spoke domains from one codebase, one domain per build (`SITE_DOMAIN`). Each run files exactly ONE report-only GitHub issue with label `site-sweep`. People and other Claude sessions triage that issue later, so every finding must stand on its own. File names below are in that repository. If it is not in your container and cannot be cloned, stop and report that it must be added to the `Portal job` task at claude.ai/code/routines.

## Hard rules

1. Report-only. Never push, never open a PR, never create a branch, never commit, never comment on, edit, label or close any existing issue or PR. Your only writes are creating the one new issue and saving this run's report on the portal. You may run builds and the repository's own check scripts locally; never commit their output.
2. Never contact any service except GitHub (reads and the one issue), the npm registry for `npm ci`, and the staff portal to start this run and save its report. Do not fetch the live sites, do not call the customer portal API (`api.wavespestcontrol.com`), Cloudflare, Google or any form endpoint, and never submit a form. Say "needs live verification" where a finding depends on what Cloudflare actually serves.
3. Never re-file a finding that is still listed in an OPEN `site-sweep` issue; cross-reference it ("see #940 B2"). Never re-flag anything `CLAUDE.md` names as an owner ruling or a deliberate choice (for example: long pipe-stuffed city `metaTitle` values, near-me phrasing on service/city pages, the 2 legal pages in `SAME_TEXT_BY_RULING`).
4. Every ranked finding must be re-verified by hand against the current HEAD before you file it: open the file, read the lines, trace where it renders. Refutation first: try to prove each candidate wrong before you keep it. A finding you could not verify goes to "Overflow one-liners" marked "unverified", or is dropped.
5. Never propose fixing a failure by widening a check: not the ALLOWLIST in `check-brand-isolation`, not the 25% limit in `check-spoke-text-overlap`, not the guards in `check-spoke-hub-links`, `check-competitor-links` or `check-internal-links`. The fix direction is always the content or the template.
6. No customer data in the issue: no customer names, phone numbers of customers, emails, street addresses. Business tracking numbers from `tracking-numbers.json` may be quoted.
7. A run that finds nothing still files the issue ("no ranked findings this week" plus the coverage note). Silence must never look like success.
8. The company name is "Waves Pest Control". Never write "Waves Lawn & Pest".

## Step 0: run once per week

List issues with label `site-sweep` (open and closed, newest first). If one was created in the last 72 hours, stop now: file nothing, and report one line naming that issue.

## Step 1: read the memory

- Read `CLAUDE.md` and `AGENTS.md` at the root of that repository in full. They are the house rules: the hub+spoke model, token-based brand isolation, "hub never links to a spoke", "a spoke links the main site only from inside a blog post (3 posts per spoke, 1 link each)", hub-only general pages (`spoke-hub-pages`), spoke variant files and `pagePath()`, the three redirect sources and the ~100-rule spoke `_redirects` window, the hub city phone maps that must stay in sync, sitemap lastmod rules, and the blog rules.
- Read every OPEN `site-sweep` issue. Their findings are "known open".
- From the NEWEST `site-sweep` issue (open or closed): take the domain number from its title and the HEAD sha from its "Window" line (`<old>..<new>`; use `<new>`).

## Step 2: pick this week's deep-dive domain (Part B)

Rotation, in order, wrapping after 6:

1. Brand isolation + hub/spoke links (token leaks, hardcoded brand or host in spoke-shared content, hub→spoke hrefs, spoke→hub links outside the 3 blog-post links, anchors vs `anchor-and-content-playbook.md` §21, legal name via `legalNameFor`)
2. Spoke text backlog (run `npm run check:spoke-text`; report the backlog count per spoke and the change since the last issue that covered this domain; name the 5 worst near copies; spoke variant files whose canonical, `urlPath`, `domains:` or `homepageSlug` break the rules)
3. Redirects (all three sources: `_redirects` order and the spoke 100-rule window, both slash forms, static-after-dynamic rules, `hubOrphanRedirects` duplicates, slugs renamed without a 301, redirect stubs listed in sitemaps; the Cloudflare bulk list is outside the repository, so mark those "needs live verification")
4. Internal links + phones (run `npm run check:internal-links` on the hub; read `resolveSpokeHref` and the nav/breadcrumb resolvers for cross-PR drift; `WAVES_HUB_CITY_PHONES` vs `HUB_CITY_PHONE_ALIASES` vs the remark token plugin, the known `punta-gorda` drift; `domains.json` `trackingNumberKey` values that have no entry in `tracking-numbers.json`)
5. JSON-LD + sitemap + head (`schema.ts`, `blog-structured-data.ts`, hand-rolled schema in pages, canonical mismatches, `noindex` pages in sitemaps, lastmod sources, `SPOKE_SITEWIDE_CHANGE`, robots, `_headers` duplicate `Cache-Control`)
6. Blog rules (run `npm run check:fact-graphics`; posts breaking the body mechanics in `CLAUDE.md`: manual TOC, `{#slug}` anchors, hero embedded in body, components in `.md`, near-me phrasing in posts, non-`tel:` phones, `spoke_links` not `[]`, `updated:`/`modified:` out of sync, fabricated E-E-A-T: founding year other than 2024, tenure claims, `fact_checked_by`)

This week's domain = the newest issue's domain + 1 (after 6 comes 1). If there is no prior issue, start at 1.

## Step 3: Part A, the commit sweep

- Window = first-parent commits on `main` from the newest issue's HEAD sha to HEAD. The clone may be shallow: `git fetch --unshallow` (or `--deepen`) until that sha is reachable. If it cannot be found, use the last 8 days.
- Every PR here already passed per-PR CI and a Codex review. Many are blog PRs from the portal's content engine whose checks only WARNED. Part A hunts what a per-PR check misses: two PRs that each pass but break a rule together (a 4th hub link on one spoke, a redirect pushed past rule 100, a shared file that gained a domain, two entries at one path), warn-only backlog that grew, a check script edited to pass, a slug renamed without a 301, a phone map changed in one of its three places only.
- Size cap: over 150 commits, rank by risk (the data and lib folders, integrations, `astro.config.mjs`, `_redirects`, `_headers`, the check scripts, workflows, layouts, then content) and review the top 60 to 80. Give the window size and the count NOT reviewed in the coverage note.

## Step 4: Part B, the deep-dive

Audit the whole domain at HEAD, not only the window. Install with `npm ci`. Build the hub with `npm run build`; build at most 3 spokes with `SITE_DOMAIN=<domain> npm run build` when the domain needs rendered HTML (pick spokes that the window touched). Run the repository's own `check:*` scripts that cover the domain. A check that fails at HEAD is itself a finding: name the check, the page and the reason it prints. Use up to 4 parallel sub-agents for clusters, then verify every finding yourself (rule 4). 4 to 12 real ranked findings beat 30 guesses. Write a "Part B verified clean" paragraph naming what you checked and found sound.

## Step 5: prior findings now fixed

For each OPEN `site-sweep` issue, check its P1 and P2 findings against HEAD. List the fixed ones, one line each with the fixing PR or commit. If none, say so in one line.

## Severity

- P0: live harm now: a wrong phone number or broken quote CTA on a live page, a hub→spoke link, a brand leak on a spoke, a page that 404s from a menu.
- P1: likely harm (lost calls, de-indexing, a duplicate-content pattern Google penalizes), or a check that can no longer fail.
- P2: a real defect with a plausible path to harm.
- P3: hygiene (stale docs, dead code, backlog that is shrinking).
- P4: catalogue only.

## The issue

Title: `Weekly site sweep YYYY-MM-DD — <Domain name>` (UTC date). Label: `site-sweep`. Create it with the GitHub tool this session provides (`gh api`, or a GitHub MCP issue tool). Body, in this order:

1. One intro paragraph: the prior open site-sweep issues by number, this week's domain, and "Report-only: nothing was pushed and no repo file was changed."
2. `**Window:**` `<old sha>..<new sha>`, date range, first-parent commit count, how many reviewed.
3. `## Part B — Deep-dive: <Domain>`: a short Method paragraph (builds run, checks run and their exit codes), then findings most severe first: `### B<n> · P<x> — <one-line claim>`, `file:line` at HEAD (or the built page path and domain), what happens, `**Failure scenario:**`, `**Fix direction:**`, `**Needs live verification:**` when it applies. Then `### Part B verified clean (refutation-first)`.
4. `## Part A — Commit sweep (<count> commits, <dates>)`: `### A<n> · P<x> — ...` in the same shape, then `### Overflow one-liners`, then `### Part A verified clean (highlights)`.
5. `## Prior findings now fixed`.
6. `## Coverage note`: what was built and checked, what was skipped and why, "No live sites were fetched", and every "needs live verification" item.

## Budget

File the issue before your time or context runs out. If you are running long, stop opening new leads, file what you verified, and list open leads in the coverage note as "not finished".

Report the issue number, this week's domain, how many findings of each severity, and the worst one in plain words. Name an open security hole only in the report, never in the issue. `needs_you` is true only for a P0.
