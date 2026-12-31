# Lane handoff — 2026-12-28

Written for the switch from one Claude account to another. It lists every
Claude lane (cloud session) that still has something left: unsaved work,
work in flight, a question waiting on Adam, or a check Adam still owes.

**Snapshot time:** 2026-12-28, about 11:25 to 11:45 UTC (6:25 to 6:45 AM Eastern).

**How this was built:** from each lane's own status line and session record,
not from reading the full chats. About 610 lanes were listed, back to the
first one on 2026-06-28; 132 open or unfinished ones were checked one by one.
Some older asks may already be settled in another lane. Customer names are
left out on purpose.

**What "unpushed" means here:** the session record carries a flag that says a
lane has work not on GitHub. The flag is a warning, not proof. A lane whose
machine shows as disconnected may or may not get its files back when woken;
that was not confirmed.

## 0. Update, 12:00 UTC: what the save check found

The 13 "Save first" lanes in section 2 were each asked to push everything and
report back. Eleven lanes have answered (ten of the 13, plus Abandoned PRs).
**Almost nothing was actually missing from GitHub**: the side branches the
records showed were early drafts of work that has since merged. Read this
section before section 2.

| Lane | Result |
|---|---|
| Abandoned PRs and outstanding work | Saved. Issue reports in `docs/audits/open-issues-2026-12-28/` on `claude/busy-gauss-lw1bcp`. |
| Portal lookup rate limiting | Already on GitHub. PR #11759 (the Claude key opens about 420 admin screens). Codex clean, full tests running; merge when `ready to merge` is green, then check live. |
| Bi-monthly order protocol and equipment | Already on GitHub: `claude/vigilant-goodall-0zmg5m`, three commits, no PR. Known leftover: some background tree and shrub amounts still use truck tank #2's rate (4 gal per 1,000 sq ft) in `scopeCalibrationsForServiceLine`, `server/services/job-card.js`; left alone because it changes mix strength. PR `tests` run has not happened. |
| McKinsey chart rule | Nothing to save; PRs #11523, #11531, #11612, #11626, #11652, #11667, #11703 all merged. |
| Rain go-live | Nothing to save; #11598, #11609, #11628, #11639 merged. |
| Trilona sealant inventory | Already on GitHub: PR #11758, open with Adam's yes to merge once Codex and full tests pass. Decisions in `docs/design/decisions/2026-12-28-*.md`. |
| Social section configuration audit | Nothing to save; #11535, #11536, #11734 merged. |
| Portal key location | Nothing to save; #11641, #11656, #11677, #11706, #11710 merged. |
| Customer preferred days availability | Already on GitHub: `claude/laughing-johnson-r8n5bi` holds one unmerged piece (even buttons and shorter words in the estimate page's "Not ready yet?" pop-up). No PR. Waits on Adam's yes to the words. When opening the PR, name the `COMPLEXITY_ACCEPTED` exception `client/src/pages/EstimateViewPage.jsx:SoftExitSheet`. Decision note: `docs/design/decisions/2026-12-26-estimate-not-ready-even-buttons.md`. |
| Pest control services catalog | Already on GitHub: `claude/wizardly-edison-djf19k`, PR #11444; remaining steps and the two owner questions are in the PR description. Side branches were merged work (#11386, #11403, #11412, #11421). |
| Recurring vs one-time pest add-on | One branch pushed: `claude/busy-cannon-termite-yearly` (termite stations on the yearly plan only). ON HOLD until the bonds question is settled; rebase first, only its last commit is unmerged. Everything else merged: #11653, #11679, #11683, #11689, #11697, #11702, #11714, #11722, #11730, #11749. |
| Field social post rendering | One branch pushed: `claude/field-social-server-removal` (removes the old field social post's server code, 24 files, 1,127 lines). No PR. It sits on a Dec 26 main, so take only the top commit `6f94feadac` onto a fresh main. Everything else merged: #11262, #11266, #11299, #11300, #11303, #11308, #11313, #11329. **Live switch left on:** `GATE_SOCIAL_VIDEOS=true` was set on the live portal on Dec 26 for one test video; Adam's yes covered that test only. Still open: switch it off, or leave it on for the test. |
| UI slop audit: the app | Nothing to save; all seven named branches and its others are merged (#11258, #11289, #11311, #11327, #11338, #11362, #11384, #11390, #11391, #11392, #11398, #11417, #11423, #11428, #11440). Its final report and review page are private pages on the old account. Still open with Adam: the new app version for #11392 (needs a Mac build and an iPhone look), the check that each app alert arrived (not built), and the Lock Screen visit card (off). |
| Admin portal UI audit | Answered Dec 31: nothing at risk. All three fixes are on main: fix 1 by #11774, fix 2 by #11808 (both from another lane, Dec 28), fix 3 by #11753. It pushed its own superseded version of fix 1 to `claude/awesome-ritchie-k5024d`; do not open a PR from it. The audit report (`docs/audits/admin-ui-coverage-2026-12-28.md`) was corrected in #12374, merged Dec 31 with Adam's yes. Still listed in that report and not started: Complete service and Edit appointment; Dashboard > Business; SEO and Reviews clutter; the estimate builder's captions and labels. Each needs a fresh look first, since other lanes changed those screens after Dec 28. The lane also reported the portal answering 401 ("revoked or account not eligible") to the old environment's portal key. |

### Update, Dec 31

- `GATE_SOCIAL_VIDEOS` stays on: Adam said "Leave it on for me to test" (Dec 31). That covers his test only, not turning it on for good, posting the test video, or more paid AI use.
- The old account's weekly limit reset on Dec 31 at 10:00 UTC.

One lane (Bi-monthly) had been disconnected since Dec 27 and still woke with
its files intact.

### Time-sensitive items that live only in the old lanes

Scheduled checks on the old account will not run if it is out of usage.

| When (Eastern) | What | How |
|---|---|---|
| Today, 7:35 AM | #11749 (mud dauber add-on) is merged but was not yet live. Once deployed, set `GATE_MUD_DAUBER_ADDON=true` on the portal service. Adam approved putting it live. | Railway variables, after the release carries #11749. |
| Today, 8:15 AM | Model switch check. At 10:41 UTC these Railway variables changed: `MODEL_FLAGSHIP`, `MODEL_DEEP`, `MODEL_VISION`, `MODEL_LAWN_CHALLENGE` from `claude-opus-5-5` to `claude-opus-5-6`; `MODEL_WORKHORSE`, `MODEL_FAST`, `MODEL_SMS_SONNET` from `claude-sonnet-5-5` to `claude-sonnet-5-6`; `MODEL_EXTREME` from `claude-fable-5-1` to `claude-fable-5-2`; `MODEL_OPENAI_REPORT_WRITER` from `gpt-5.6-sol` to `gpt-6.2-sol`. | Read production logs since 10:43 UTC for model errors; confirm the ads-route-fill job at 11:05 and 13:05 UTC reported no ZIP or stale-spend problem; read the one number note from the 10:30 UTC dashboard check in the morning operations email. Undo is setting the old value back. |
| Today, 9:30 AM | Road lines on the Board. Live with `GATE_BOARD_ROADS=true`, but nobody has seen Google answer yet. | Open Schedule > Board on a day with stops; Railway http logs should show 200 for `POST /api/admin/dispatch/roads` and app logs no "[roads] no road from Google". |
| Today | Two document cards (technician offer letter, handbook with the new score wording) went into Ask Waves > Waiting for you at 4:41 AM and clear after about a day. | Tap both, issue them from Staff documents, then enter the tech's signed date in Staff > Pay > Rewards. |
| Wed Dec 30, 12:05 PM | The Venice chimney cap social post is still scheduled and Adam wants it stopped. The stop card depended on #11734 being live. | Social media > Posts > Next > Unschedule. |
| Before Feb 26, 2027 | A new call transcription model is needed before OpenAI shuts off the current one. Not started, no approval yet. | — |

### More open items the lanes reported

- **Portal key:** it is saved on the old account's environment and does not
  carry over. In the new account, make a key in Settings > Account > Access and
  save it for `portal.wavespestcontrol.com` (`docs/claude-portal-access.md`).
  Renew stops the current key.
- **Trilona:** which Gentrol was used (mixed at 1.5 oz per gallon; regular is
  1); first stock counts of Advion Evolution and of wire mesh in 6 × 9 pieces;
  whether to switch off the two older Advion gels in Inventory.
- **Services / nest add-on:** termite bonds; whether texts and chat should say
  we do not handle honey bees; whole-home and business cockroach prices after
  talking to the second tech (stays $350 until then). Old service rows are not
  deleted until Adam or Virginia confirms no customer still has them.
- **Truck and van:** second truck choice (F-150 with a 100-gallon rig was
  leading; lawns per busy day and overnight parking unanswered); van warranty
  start date; trap purchase dates; spill kits; van maintenance records (an oil
  change and tire rotation were planned for Dec 28).
- **Optional, needs Adam's yes:** remove `HERMES_SERVICE_TOKEN`,
  `LINK_WORKER_SECRET_HERMES`, `LINK_WORKER_SECRET_HERMES_VENDOR`,
  `LINK_WORKER_SECRET_HERMES_COMMITMENTS` and `GATE_HERMES_COMMITMENTS` from
  Railway; the code that used them is gone.

## 1. How to pick up in the other account

1. A lane cannot be moved between accounts. Only what is on GitHub carries over.
2. In the new account, connect GitHub and give it access to
   `wavespestcontrolfl/waves-customer-portal` (and `wavespestcontrol-astro`
   for website work).
3. Environment settings are per account: network access, saved credentials
   (the portal connection, Railway), setup script and scheduled tasks all need
   setting up again.
4. Start a new lane on the repo and name the branch or PR to continue, for
   example: "continue PR #11753 on branch `claude/awesome-ritchie-k5024d`".
5. Paste the matching row from this file as the handoff note. The new lane has
   no memory of the old chat. `CLAUDE.md` comes along with the repo.
6. The weekly usage limit on the old account resets Thursday 2026-12-31 at
   about 5:00 AM Eastern. Lanes there can be reopened after that.
7. Set effort to medium on each lane yourself; it cannot be changed from
   another lane. On the old account, `Abandoned PRs and outstanding work` and
   `Admin portal UI audit` were on max.

## 2. Save first: work that exists only on a lane's machine

Open each of these in the old account and tell it: "commit everything,
push every local branch to GitHub under a `claude/` name, and list the branch
names". Do this before anything else.

| Lane | Machine | Main branch | Only on the machine |
|---|---|---|---|
| Recurring vs one-time pest add-on | disconnected | `claude/busy-cannon-i72rnl` | `local/mud-dauber`, `local/sanitation`, `local/services-step2`, `local/termite-inspection`, `local/termite-merge`, `local/vehicle-roach`, `stain-notes` |
| Pest control services catalog | connected | `claude/wizardly-edison-djf19k` | `tmp/add-customer`, `tmp/book-series`, `tmp/change-plan`, `tmp/s3`, `tmp/s4`, `tmp/s4b`, `tmp/series-moves` |
| Field social post rendering | disconnected | `claude/dazzling-dirac-wrwdmg` | `sv-check`, `sv-post2`, `sv-youtube2` to `sv-youtube6` |
| Portal key location | disconnected | `claude/kind-babbage-qlfnpe` | `claude/claude-changes-local`, `claude/claude-key-local`, `claude/truck-score-local`, `claude/truck-service-local` |
| Customer preferred days availability | disconnected | `claude/laughing-johnson-r8n5bi` | `part2-local`, `part3-local` |
| Rain go-live | disconnected | `claude/sharp-dijkstra-y0cau5` | `board-reminders`, `board-weather` |
| Social section configuration audit | disconnected | `claude/gallant-rubin-pnb6z1` | `social-cleanup`, `social-page` |
| Admin portal UI audit | connected, working | `claude/awesome-ritchie-k5024d` | `local/failed-charts` |
| Bi-monthly order protocol and equipment | disconnected | `claude/vigilant-goodall-0zmg5m` | 3 commits never pushed |
| McKinsey chart rule | disconnected | (pushed) | `local-model-audit` |
| Trilona sealant inventory | connected, working | `claude/gifted-pasteur-n684y6` | flagged unpushed; PR not opened yet |
| Portal lookup rate limiting | connected, working | `claude/exciting-fermi-1uf9ia` | flagged unpushed |
| UI slop audit: the app | disconnected | none checked out | seven `claude/` branches: `cancel-form-cleaner`, `photo-id-wording`, `photo-step-fit`, `request-examples`, `request-sent-message`, `shorter-my-property`, `weekend-best-day` (push state not confirmed) |

Flagged unpushed, machine disconnected, no file record at all. These asked
"should I open a PR?" and never got an answer, so built work may be sitting
there:

- Wave-consistent UI and sliding animations (bar, new caller screen, dismiss fix)
- Pest control service rate lanes (three screens)
- Email section links and send button (email changes, including the like)
- Turbine Bay cartridge image rendering (0-0-62 matched; 10 bag photos and 7 liquids open)
- Tech visit appointment warnings ("switch-off pushed to branch", no PR)

Files that were never in git (scratch folders on the lane's machine):

- Florida newspapers media outreach: pitch emails and a PDF fact sheet
- Digital rodent bait station report: station maps "built and saved but not live"
- Consistent filters and tabs across views: local draft of the tap-a-row screens
- Drawings and mockups in any lane waiting on a "build as drawn?" answer

## 3. In flight right now

These were working at snapshot time. Each was asked to push a
work-in-progress commit to its own branch.

| Lane | Branch | PR | Where it stands |
|---|---|---|---|
| Abandoned PRs and outstanding work | `claude/busy-gauss-lw1bcp` | #11678; Dependabot #11634, #11635, #11638 | Confirmed saved. Four of five open-issue reports are in `docs/audits/open-issues-2026-12-28/`; the fifth was being written. Waiting on #11678 tests and the #11634 re-run. Parked PRs #8549 and #8014 closed with branches kept; Dependabot #11636 and #11637 closed with a skip note. |
| Admin portal UI audit | `claude/awesome-ritchie-k5024d` | #11753 | Three fixes: (1) failed charts say it once, pending; (2) Fast Complete sheets lose capitals and white buttons, pending; (3) Deliverability never shows a failed number as zero, in Codex review. |
| Portal lookup rate limiting | `claude/exciting-fermi-1uf9ia` | — | A production build was stuck for 12 minutes and it was rebuilding the approved commit; then scanning 62 untraced portal screens for side effects. |
| Recurring vs one-time pest add-on | `claude/busy-cannon-i72rnl` | — | Mud dauber nest add-on in review; full tests next, then merge. A sign-off list test was failing earlier. |
| Trilona sealant inventory | `claude/gifted-pasteur-n684y6` | not opened | Running. See its questions in section 4. |
| Ants, roaches, spiders library (parent of the Brief lanes; earlier titled "Unfinished briefs status") | `claude/brave-albattani-wpi309` | — | Codex reviewing the combined pest card; full tests next. |
| Brief: Bora-Care | `claude/bora-care-brief` | — | Pushed. Codex review clean; waiting on the full test run. |
| Brief: Termite liquid | `claude/remove-termite-liquid`, `claude/drop-trenching-price-row` | #11747, #11756 | Pushed. #11747 test re-run and #11756 full tests pending. Touches the Astro website repo too. |
| Brief: Bee and wasp | `claude/bee-wasp-brief` | — | Pushed; still building the card. Bifenthrin program text drafted. |
| Brief: Mosquito | `claude/mosquito-brief-card` | — | Pushed; SOP rotation fix passes, server suite was running. Uses N95/P100 masks wording. |
| Brief: Palm injection | `claude/palm-injection-card` | — | Building again; one commit pushed. |
| Brief: Bed bug | `claude/bed-bug-brief` | — | Screen written; tests next. |
| Brief: Termite foam | `claude/termite-foam-card` | — | Building again; one commit pushed. |
| Brief: Termite bait | `claude/termite-bait-card` | — | Building again; one commit pushed. |
| Brief: Lawn | `claude/lawn-brief-card` | — | Building again; two commits pushed. |
| Brief: Flea | — | — | Ready to read; no question stated. |
| Vantage Earns payment (earlier titled "Real-time per-service margin tracking") | `claude/quirky-shannon-4euugm` | — | Codex reviewing; full tests next. |
| Meta classes in Waves admin | `claude/loving-brahmagupta-c745um` | — | Running in its scratch folder; had three questions for Adam. |
| Technician rules and alerts (earlier titled "Customer payment methods policy") | `claude/loving-wozniak-yij8zm` | — | Waiting on an "Is that OK?" |
| DUI for the guarantee | `claude/admiring-clarke-iu6w6y` | — | Staff-guide fix passed Codex; full tests queued, merge after. |
| Customer preferred days availability | `claude/laughing-johnson-r8n5bi` | — | Answer labels shortened; review and full tests still to run. |
| Social section configuration audit | `claude/gallant-rubin-pnb6z1` | — | Stop-post feature not live; rechecking the chimney post. |
| Rain go-live | `claude/sharp-dijkstra-y0cau5` | — | Board fixes live; road-lines check pending. |
| New construction termite permit | `claude/gifted-mccarthy-gvwon7` | — | Footers-only pricing live; thick-edge step being checked. |
| Add cost change | `claude/charming-noether-gzxe2d` | #11741 merged | Checking the live site. |
| Bids admin UI, anti-slop rules | `claude/friendly-fermat-3uzvj3` | — | Build live; permit check scheduled. |
| Liquid measuring devices for thick liquids | `claude/eloquent-sagan-oow8bn` | — | Safari merge confirmed; will message when live. |
| Lanes with attachments | `claude/focused-cray-ijxlnf` | — | Merge confirmed; going live, re-check pending. |
| AI draft rendering and button overlap | `claude/peaceful-edison-dljlex` | — | Messages fix live; drafts-failing check scheduled for Monday. |
| Rules blocking text messages | `claude/upbeat-maxwell-9z709r` | — | Text changes deployed; checking live logs. |

Scheduled checks ("scheduled Monday", "permit check scheduled") live on the
old account and will not run on the new one.

## 4. Decisions waiting on Adam

### Build or merge go-aheads

| Lane | Question |
|---|---|
| Brief: Palm injection | Is the drawing good to build, or what should change? |
| Brief: Bed bug | Put the bed bug screen from the drawing into the portal? |
| Brief: Termite foam | Build the foam card as drawn, with the 30-day check on it? |
| Brief: Termite bait | Build the termite bait stations card as drawn? |
| Brief: Lawn | Build as drawn, with Zylam for mealybug at 0.9 fl oz per gallon? |
| DUI for the guarantee | Build option A with the button on the service report? Should the one-spot guarantee have the 4-visit limit? |
| Trilona sealant inventory | Which Gentrol, regular or Complete? How many tubes of Advion Evolution? Switch off the two older Advion gels? Open and merge the PR? |
| Bi-monthly order protocol and equipment | Approve the PR for the menu fixes. Which products to add to bi-monthly, which equipment is missing, does Cytogro stay, backpack spray rate for shrubs. |
| Wave-consistent UI and sliding animations | Open a PR with the bar, the new caller screen and the dismiss fix? |
| Pest control service rate lanes | Open the PR for the three screens and merge once review and tests are clean? |
| Email section links and send button | Open a PR for all the email changes, including the like, and merge when checks pass? |
| Turbine Bay cartridge image rendering | Use the shared LESCO bag pictures for those 10, with 0-0-62, in one PR? |
| Admin notifications audit | Yes to the three suggestions (payroll alerts owner-only, keep the Monday card removed, keep customer text alerts on) and open the draft PR? |
| Spider and ant treatment rate sections | OK the Crosscheck mound rates (1 fl oz per 1 gal up to 12 in, 1 fl oz per 2 gal larger) and the merge. Fire ant work was handed to the Crosscheck and Delta Dust rates lane. |
| Merged UI sections scope | Build A for both Schedule and Today and merge once tests and review pass? AI-written short lines stay off until their cost is approved. |
| Waze admin notification settings | Build all three parts, with those three tech alerts locked on and "left behind" off to start? |
| Waze admin mobile swipe navigation | Build and merge once checks pass? |
| Review requester delays by service | Are days 10 and 14 right for weeds? Build the four changes? |
| Pre-booking lawn assessment process | How much dead lawn is too far gone (start at about half)? OK steps 1 to 3 as the first build? |
| Tech visit appointment warnings | OK the mockup and the PR. |
| Home details on complete service report | Build these six screens as shown? |
| Estimator engine mobile UI | Start building into the real estimator now? |
| Admin portal low stock purchasing | Build the truck reminder card like this? |
| Protocol section rendering | Reply yes to change the pest cost records. |
| Admin UI rules and variations | Add the three rules to the UI rulebook? |
| Pre guides roadmap | Approve building four guides, plus three answers. Two PRE guides were drafted in the chat only. |
| Straight line estimate time-of-day cut | Start Reschedule next? |
| VA loans lead generation | Build the Lodging tab now? |
| UI slop audit: the app | Start the new app version, using the Mac for the build? |
| Property lookup metrics calculation | Pick up #2256 or the #2285 P1s? |
| Estimate section UI and billing display | PR #2194, four fix rounds, CI green: babysit, continue or pause? |
| Email "to" field customer search | PR #2193 opened: watch and autofix? |

### Business rulings

| Lane | Question |
|---|---|
| Brief: Two-step checklists | Who pays for the plugs: the customer or Waves? |
| Brief: Gaps across all | Do you have the Arborjet QUIK-jet Air, a different injector, or none? |
| Pest control services catalog | Yes or no on the $249 renewal. Keep the 5 and 10-year bonds on the yearly plan? |
| Initial cleanout usage | Small mud dauber nests free on every pest plan with that switch on, or charged extra? |
| Matt and Tex clip quotas | Confirm: visible target of 2 clips a week, no consequences for the first month, remove the old "OK to post" tick. |
| Field social post rendering | Switch the glasses videos off in the live portal for now, or leave them on for your test? |
| Shadow, on, and off gates audit | OK to delete `GATE_LAWN_NO_SEASON_BOOST` and `GATE_PAYMENT_FAILED_ENROLL` from Railway production (one restart) and open a PR adding 4:40 AM to the restart warning? |
| Technician rules and alerts | "Is that OK?" (read the lane for what). |
| Meta classes in Waves admin | Three questions in that chat. |
| Unfinished work across lanes | Its open questions, starting with 1, 7 and 8. |
| McKinsey-style agent performance charts | Which vendor numbers (1 to 27) you keep; are Veseris and Gemplers spelled right? |
| Estimator engine palm tree quoting | Confirm $20 / $30 / $45 (or $50), $75 minimum. |
| Estimator engine rodent and termite base stations | Run the Carbon test at a few dollars of Gemini usage? |
| WDO inspection booking price (PR #8729) | "unknown 150" or "unknown 250"? |
| One-click service upsells (PR #8262) | Three answers before merge. |
| Second tech scoreboard and schedule rendering | Which of the four to build; leaderboard, perks and points rulings. |
| Client presentation for recurring services | Four decisions. |
| Meta glasses service report capabilities | Five decisions; a voice plan was drafted in the chat. |
| Long report text cleanup and UI mock-ups | Choose A or B. |
| Report section necessity | Pick one of three options. |
| Select boxes UI designs | Pick design A, B or C and the "Too expensive" handling. |
| Competitor search volume analysis | Pick option 1, 2 or 3. |
| PPC admin UI layout | Does the layout look right? |
| Chemical solution inventory chart | Which products changed, and scope. |
| Waves admin protocols section (Mac) | Reply "keep card, with ask" or similar; nothing built. |
| fix appt-sweep (Mac) | Reply "nov27 done" and "tony 5/4/skip". |
| Wind speed and direction slider | Say if you did not hand the slider PR to another lane. |
| Visit scheduling slider screen | Say if you did not ask another lane to take over Quick Move. |

## 5. Things only Adam can do or send

### Switches, secrets and settings

| Lane | Action |
|---|---|
| Technician discounts setting | In Railway production add `GATE_TECH_ESTIMATE_DISCOUNTS=true`; check `GATE_WALKUP_TECH_ESTIMATE` is true. |
| Railway access | In Railway add `GATE_TECH_PRICE_CHANGES=true` to the portal's variables, then deploy. |
| Team chat messaging UI | Set `GATE_OFFICE_CHAT=true` in Railway. |
| Access gates for second tag (PR #10577) | Two gates to flip in Railway. |
| Flipped flags and side effects | Turn on the first four flags; send Features screenshots. |
| Main test failure alerts | Save the `CLAUDE_MAIN_RED_TOKEN` secret (PR #11157 merged; alerts start once it is saved). |
| Merge batching by throughput | Add repository variable `MERGE_BATCH=on` on the Actions variables page. |
| Welcome email for recurring appointment | Give the `GATE_APP_INTRO_EMAIL` value, or check it. |
| Text limit switches | In Staff, open the second tech's row, tap Skills, set General pest, Mosquito, Lawn tree and shrub, Rodent trapping and bait, Rodent exclusion and inspection, and Termite to Qualified. |
| Portal key location | Open Ask Waves > Waiting for you, tap both document cards to save the drafts, then issue them from Staff documents. Van maintenance records still need entering. |
| Waves admin referrals | Reject the demo referrals in Referrals > Queue, or reconnect the Mac. |
| Claude download on Mac | Quit Claude and reopen it, check Settings > Claude Code > Remote Control is on, reply "ready". Say whether the Claude Code sign-in on the Mac changed. |
| Handover script in PR 10588 | Run the practice run on the Mac and paste the results. |
| Pest control operator dashboard redesign | Tell the Mac lane the branch was pushed. |

### Photos, documents and measurements to send

| Lane | What to send |
|---|---|
| Lawn rig test checklist | Spray 20 × 50 ft at your normal pace and send the time (target 41 s). |
| Granule spreader settings | The cup weights. |
| Transit maintenance and service records | Was the last oil change at 20,000 miles, or one since? |
| Topchoice label and SDS | The five missing documents. |
| Waves SWFL diagnostic training program | Photos for cold stress, dog spots and scalping (wide and close-up, no people). |
| Bare laminate gloves selection | The door hanger design from the Mac, or say to make one from the business card. |
| Unfinished briefs / pest library | The wording for the website change. |
| Trelona product pictures and prices | LESCO 24-0-11 bag picture or item number (098604 or 098631); the price-list answer; supply and tool photos. |
| Products needed for 15 items | Label links for Delta Dust, TriStar and Distance; the LESCO CrossCheck Plus label PDF; do techs carry Dismiss 64 oz? |
| Pest control equipment inventory | Amazon screenshots of the web duster, the Hoover and the Invatech. |
| Lesco and Flexzilla equipment inventory | Which is yours, the upright or the one on legs? |
| WDO inspection form preview | Get the WDO sticker wording checked, then order the roll. |
| WDO auto-fill form | Order the print file (`waves-wdo-inspection-notice-print.pdf`, 5.45 × 4 in); check the first WDO form and the first bait stop text. |
| Phone sound quiet on speaker loud | Are the Meta glasses paired to this phone, and did it start around Dec 19? |
| Push notification issue | Did the tech get the texts? |
| AI review response | Is it the status label or an AI Reply error? |
| Prepaid invoice text message content | An invoice number to test with. |
| Wordy notes text consolidation | Run the 20-note test (#10377 merged). |
| Chart rendering speed and McKinsey headers | Open Quotes > Dashboard and the Dashboard Business tab, then say how it looks. |

## 6. Open pull requests, pushed but not merged

Safe on GitHub. Each still needs Codex and the full `tests` run before merge.

| PR | What | State |
|---|---|---|
| #11753 | Deliverability never shows a failed number as zero | Codex reviewing |
| #11747, #11756 | Termite liquid removal; drop trenching price row | tests pending |
| #11678 | X visit videos only | tests pending |
| #11634, #11635, #11638 | Dependabot | Codex and tests run; #11634 re-run pending |
| #10712, #10713, #10714 | Voicemail (ready), Calls and cleanup (drafts) | merge in that order |
| #10678 | Late drive line counts | Codex and full tests pending |
| #10676 | Lead card cleanup | comment `@codex review`, then merge |
| #10666 | Remove the On site button | check GPS arrival misses first |
| #10577 | Access gates for second tag | merge state not stated |
| #10398 | Consolidated dropdown replacing phone and quote | open |
| #8729 | WDO inspection booking price | waits on the 150 or 250 answer |
| #8262 | One-click service upsells | waits on three answers |
| #2193, #2194, #2219 | June work: email "to" search, estimate UI and billing display, GPS tracker display | old; likely stale |

Older branches pushed with review fixes and no stated PR outcome:
`claude/rain-engine-winston-error-lq22wy`,
`claude/pest-treatment-email-templates-vhx9jf`,
`claude/recording-processing-transcription-xs8gx6`,
`claude/estimate-acceptance-status-yfx0ck`. Quote QR lead commission credit
(Mac) was in Codex round 2 with two issues sent to its build lane.

## 7. Lanes that stopped at a usage limit mid-task

| Lane | Date | What is known |
|---|---|---|
| Ways assessment service document | Dec 20 | Stopped while opening eight pull requests; pieces 6 and 2 (screen) pending. Branches named in its task list: `claude/assessment-report-cards`, `-staff-edits`, `-estimate-freeze`, `-estimate-section`, `-review-preview`. Largest single item at risk. |
| Status icons restyle to match Waves admin | Dec 21 | `claude/optimistic-wright-9aghaq`, no commits; anything there is loose files. |
| Staff and recruiting admin UI | Dec 21 | Branch `claude/busy-curie-1ydy2k` pushed. |
| Admin portal agent section redesign | Dec 20 | Branches `claude/agents-runs-models-restyle` and `claude/admiring-mayer-gyqblb` pushed; has an open question. |
| Prep guide sending issue | Nov 20 | `claude/beautiful-goldberg-p98qkk`; state unknown. |
| Timer modification for unclosed appointments | Aug 1 | No record of what was built. |
| Reschedule links in reminder messages | Jul 2 | No record of what was built. |
| Customer estimate UI improvements | Jul 4 | No record of what was built. |

## 8. Lanes that ran on Adam's Mac

Their files are on the Mac, not in the cloud, so the account switch does not
lose them.

- Mic plan: speech-to-text engine test (Dec 21): lost its connection mid-turn
  and may still be running on the Mac.
- Dashboard scorecard deduplication plan, audit equipment, MobileDispatchList
  stop buttons, and two unnamed lanes (Dec 21): ready to read.
- Waves admin app look decision (Dec 4): local copy at
  `ops-oneshots/admin-looks-6-concepts-2026-12-03/index.html`.
- Several archived "fix job-health", "fix data-checks" and "fix claude-queue"
  lanes (Nov 7 to 10) ask for a local install script under `~/ops-oneshots/`
  to be run. Not checked one by one.

## 9. Checks Adam still owes on shipped work

Work that is live but was tested only with made-up data, or that asked for a
look on a real phone.

**Inventory and Staff settings**
- Check Taurus SC, Crosscheck, Gentrol EC3 and MSM Turf EPA numbers in Inventory.
- Enter count 1 for the NYKKOLA sprinkler gauge.
- Set a starting count for traps before using the Traps box; Victor rat traps were to be set before the trapping job.
- Save a setting on an Inventory product and reopen it to confirm it stuck.
- Check Credentials under Compliance (new Inventory-style layout).
- In Staff > Team: enable "Can create estimates"; tick each technician allowed to buy; check work days and shift hours; confirm a tech's cell is saved on his Staff profile.
- Confirm the vehicle agreement says no personal use and after-hours tracking.
- Before the next pay run, check Staff > Pay for expected settings and amounts.
- Check Work ID: job title, photo and applicator license before the next gate.
- Sting Nematode and Leaf and Sheath Spot still need photos; 58 product pictures are still missing (listed in PR #10738).

**Phone checks**
- Voice dictation in the truck; the star (tidy) button; Show last answer in Waves AI.
- Tab swipe on the last 11 admin sections; swipe to close; the fixed switch.
- PDF button on the accepted estimate screen.
- Mic, attach and Undo on the new email screens.
- Thumbs-up button next to Forward on a sent email.
- QR code scan and light-mode check.
- New cart: do a practice run before enabling real buying.
- Clip upload: Schedule > visit > Complete service > Social > + Clip.
- Build and install the newer Waves Admin app version in Xcode (1.13 and 1.16 were both named).

**First real use**
- First real closeout through the Follow-ups tab; retry was not exercised.
- The three Dec 23 to 24 closeouts not sent: tap Retry or Discard on each.
- Whether closeout screen 4 shows two services together.
- The unassigned-visit card with real visits.
- First real weed-only text, for the "Hey, it's Adam" style.
- First real lead card with a suggested reply.
- A stop booked from a recent call (calls-and-texts change).
- A termite visit and the peppermint search.
- Wind and rain caution on the next windy day with a cockroach or flea job.
- A new Lawn plugging estimate, to confirm saved lawn sizes are used.
- Linked-job reminder wording: no real customer message has gone out yet.
- Calls, Quotes and Leads after the five audit fixes; live data was not checked.
- New notification screens: open a few notifications.
- Field view > Scoreboard on your account.
- The schedule list for repeats after the cleanup.
- Diagnose under Schedule > SOPs > Lawn; a technician running the new screens on the next route.
- Termite renewal: the draft agreement still needs wording fixes.
- Confirm Anthropic 30-day retention, or the star button falls back to OpenAI.

**Offered, not started**
- Delete the unused `ibStorage.js`.
- Remove the leftover Kieserite wording in Diagnose.
- Compare the old Today page with Schedule.
- A test-fix PR from the "Open hours and pending items" lane.
- Bring-list items for an assessment visit (iPad, flashlight, hand lens, specimen jar).
- Tech photos on Schedule (mockup ready, photo on the right recommended).
- Commission audit: compare the commission ladder, the 10% and 5% lock dates and one-time job pay rules against the portal code; report only.
- Offer bank Auto Pay to repeat Zelle customers.
- Lawn margins: the leak is the 10 to 20% tier discount on mid and large lawns.

## 10. What this file does not cover

- Full chat history of any lane.
- Whether a disconnected lane's files survive being woken.
- Whether the lanes asked to push at 11:24 UTC all did; only one confirmed.
- Lanes that were archived or marked complete with nothing left to do.
