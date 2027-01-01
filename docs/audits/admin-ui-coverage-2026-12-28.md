# Admin UI coverage: what is not on the new admin UI or the anti-slop rules

December 28, 2026. Rules: [the phone-first contract](../design/admin-ui-consistency-contract.md) (new admin UI, and its No explanatory text, Fewer clicks and No clutter rules, which this report calls anti-slop). Paths are under `client/src/`. Read-only audit: no screen was changed.

Updated December 31: the fixes of December 28 are marked done wherever they were still listed as open, and two counts are corrected (see [Corrections](#corrections)). No screen was opened again for this update, so everything else stands as checked on December 28, and [findings expire after 14 days](../sweep-notes.md#findings-expire-after-14-days). The same day, the words on staff screens were checked against the screen-wording rule: see [Words on staff screens](#words-on-staff-screens).

## Answer

1. **No menu section is still on the old look.** All 30 menu sections sit in the new frame: yellow buttons, Roboto, the shared header, text tabs, in light and dark.
2. **The old code that is still on screen is inside Schedule.** The full Complete service form and Edit appointment come from `pages/admin/SchedulePage.jsx`, a 24,965 line file from before the new admin UI. It was re-colored, not rebuilt. Of the 81 admin files still built by hand, 66 are reached from Schedule.
3. **The sign-in and two-step pages** match the look but are built by hand, not from the shared parts.
4. **Seven places need an anti-slop pass:** Schedule's Complete and Edit pop-ups, the Fast Complete sheets, the estimate builder, Dashboard › Business, SEO (Links, Analytics, Sites), Reviews (Incentives, Requests), and Messages › Templates › Deliverability.
5. **Three leftovers repeat across many sections:** raw server text after a failure line, number tiles and rows of zeros, and icons or long labels on buttons.

Done December 28:

- Messages › Templates › Deliverability shows its red line and Retry alone when the load fails, with no zeros (#11753).
- Quotes › Dashboard and Dashboard › Overview leave out a chart that could not be read; the red line says it once (#11774).
- Fast Complete sheets: section titles are in sentence case, the red button on the discard step is gone, and Cancel, Skip, Keep, Remove and Discard are plain words (#11808).

### Corrections

Added December 31. Two counts in the first version came from the code scan and were written as counts of screens.

- **"Unavailable" on every chart card of every section Dashboard.** It was listed as a fourth leftover on many screens. On screen it was two: Quotes › Dashboard and Dashboard › Overview. The other section Dashboards already showed one red line alone, because `components/dashboard/ChartsTab.jsx` draws no cards when its read fails. The 19 was a count of the chart builders that call `blankSlide`.
- **32 white outlined buttons on the Fast Complete sheets.** That was a count of `variant="secondary"` in the code, not of buttons that were wrong on screen. #11808 changed the ways out and the actions. Most of what it left are answer choices, product tiles and on-off buttons. Those are not action buttons: they stay white, and blue when picked (contract rule 2, "Blue identifies navigation, selection and disclosure").

## How it was checked

- **Code scan.** All 869 admin files were read by a script: 612 carry the repo's "converted" mark, 257 do not; 788 are built from shared classes, 81 by hand.
- **Screens.** The app ran on this machine with made-up sample data. More than 700 screen states were photographed at phone width (390px) and desktop width (1440px), with a dark mode sample and a technician sample, and looked at by eye. Every pop-up on a Schedule visit was opened.
- **Not touched.** The live portal was never opened, no customer record was read, nothing was sent.

Two columns are used below.

- **New admin UI:** Yes / Yes, hand-built (looks right, made by hand so it can drift) / Partly / No.
- **Anti-slop:** Clean / Small / Needs a pass / Not seen (the screen showed only an empty or failed state here, so it is judged from code).

## Section by section

### Daily

| Section | New admin UI | Anti-slop | What is left |
| --- | --- | --- | --- |
| Schedule: list, grid, tabs | Yes | Small | Month view opens with four number tiles ("4 Total Services", "1 Completed") and count chips. List caption "Reminders & Drive-Bys 30 minutes each". Amber box around "Could not load reminders." Button "Block Time". |
| Schedule: Complete service, full form | **No** | **Needs a pass** | See [Complete service](#complete-service-full-form). |
| Schedule: Edit appointment | **Partly** | **Needs a pass** | See [Edit appointment](#edit-appointment). |
| Schedule: New appointment | Yes, hand-built | Small | 668 hand-set styles. Its own title bar with a small × on the left and Save on the right. Tab "Reminder / Drive-By" is not one word. Long button "Schedule appointment". |
| Schedule: appointment sheet | Yes, hand-built | Small | Long buttons: "Quick Move Appointment", "Book next appointment", "No treatment needed", "Review & checkout", "Complete service". |
| Schedule: Checkout | Yes | Small | "Add Service" and a two-line "Add Item or Discount". Tag icon. Sentence "Applicable sales tax or estimate deposits are finalized on the invoice." |
| Schedule: Brief, treatment plan | Yes, hand-built | Small | One failed load is said three ways: a boxed "Could not load: Service protocol.", then "Service protocol unavailable", then "Some of this visit could not load." |
| Schedule: Cancel, Quick Move, More actions, Block time | Yes | Small | Saved-card warning boxed inside a card. Quick Move shows a failure in a red-tinted box. More actions has an icon on every row. Block time placeholders give examples ("e.g. CareerSource OJT call"). |
| Schedule: Reschedule, No treatment, Text customer | Yes | Clean | |
| Schedule: Fast Complete sheets (7 visit kinds) | Yes | Small | Done December 28: titles and buttons. Graded from what is left on the list, not from a new look at the screen. See [Fast Complete sheets](#fast-complete-sheets). |
| Schedule: Board, Follow-ups, Truck, SOPs, Gates, Reports | Yes (from code) | Not seen | When the page cannot load, SOPs shows six red lines, each with its own Retry. |
| Schedule as a technician | Yes | Clean | |
| Messages | Yes | Small | Email rows carry outlined pills ("Customer", "Lead", "Invoice"). "Invoice — not logged". Card "Email activity 7 unread · 12 today". Filter row All, Unanswered, Unread, Unknown, Spam sits beside search. "Nothing owed." Calls, Routing, text templates and Automations: not seen. |
| Messages › Templates › Deliverability | Yes | Small | Done December 28: a failed load shows its red line and Retry alone. It used to show tiles reading 0 and 0%, "Missing" beside both unsubscribe groups and "No sends in the last 30 days." Left: five number tiles, Title Case labels ("Provider Configuration", "Recent Status Counts"), stored words shown as kept ("spam_report"), and the sentence "SendGrid status lives in Settings > Integrations." `pages/admin/EmailTemplatesPanelV2.jsx` |
| Quotes: Leads | Yes | Small | "Source unknown" with a question-mark icon. |
| Quotes: Dashboard | Yes | Clean | Done December 28: a failed load shows its red line and Retry, and leaves out the charts it could not read. |
| Quotes: estimate builder | Yes | **Needs a pass** | See [Estimate builder](#estimate-builder). |
| Customers: list | Yes | Clean | Health, tier and stage colors are kept on purpose. |
| Customers: record | Yes | Small | Billing: a long warning with three dashes, in a box, in a card. Fillers "No invoices", "Per visit (not set)", "0 events loaded", "No activity in this category." Contacts starts closed. |
| Dashboard: Overview | Yes | Small | Done December 28: a failed load leaves its charts out under the one red line. "No data yet" still shows where a feed has nothing. |
| Dashboard: Business (Today, Growth, Profit, Retention, Cash) | Yes | **Needs a pass** | See [Dashboard › Business](#dashboard--business). |

### Money

| Section | New admin UI | Anti-slop | What is left |
| --- | --- | --- | --- |
| Invoices | Yes, part hand-built | Small | Icon on "Record check". `pages/admin/AdminInvoicesPage.jsx` has 120 hand-set styles. |
| Recovery | Yes | Clean | "No unsent drafts older than 24 hours." |
| Payers | Yes | Clean | "No payers yet". |
| Banking | Yes, part hand-built | Small | Number tiles. Cash forecast tab is hand-built. |
| Taxes | Yes, part hand-built | Small | Number tiles ("Tax collected", "Book value", "Net income"). Long buttons ("Upload statement CSV", "Sync from Bouncie", "Confirm for depreciation"). "Notes (optional)". Mileage and Advisor are partly hand-built. |
| Ledger (off the menu) | Yes | Clean | Shows only "Turned off". |

### Field

| Section | New admin UI | Anti-slop | What is left |
| --- | --- | --- | --- |
| Documents, Assessments, Contracts (one page) | Yes | Small | Prospects: service choices and a status list sit outside Filters; "List failed (404)"; "No assessments yet". Requests: status chips outside Filters; envelope, bubble and bell icons on Email, SMS, Remind; "SMS 0". Open form: seven long buttons ("Preview report", "Portal invite"). |
| Services | Yes (from code) | Not seen | Every tab was empty or failed here. Mixing › Calculator centers its failure line in a card with a small Retry. |
| Pricing | Yes | Clean | |
| Equipment | Yes, hand-built | Small | Dashboard table headers in Title Case ("Total Miles", "IRS Deduction"). Raw server text in failure lines. |
| Inventory | Yes | Small | Filter row "All 1, In Stock —, Low Stock 0, Missing Documents". Price match: a gray paragraph and "Emailed to you every Monday. Mark sees nothing until you send it." A closed list "On Mark's sheets, not bought this year (1)". |
| Compliance | Yes | Small | "All 1, Attention 0, Archived 0". "not entered" under four certificates. "HTTP 404" in a failure line. |
| Knowledge | Yes | Small | "Ask a question" with an icon. "1 entries". Facts › Approved explains itself in a heading and a sentence. Health: "1 written articles • 0 issues • 0 tech-visible • 148 cited facts". Card inside a card. |

### Growth

| Section | New admin UI | Anti-slop | What is left |
| --- | --- | --- | --- |
| Reviews | Yes | **Needs a pass** | Incentives is a row of zeros: "Pending $0, 0 unpaid", "Unmatched 0", "Earned $0, 0 bonuses, 0 reviews", "Paid $0", "Not configured", "No monthly cap", plus empty cards titled "Unmatched" and "Leaderboard". Icons on Refresh and Export. Requests › Pipeline: icon-only phone and message buttons, chips All, Hot, To ask, Asked, Reminded. Title Case ("Total Reviews", "All Locations", "Mark Pending Paid"). |
| SEO | Yes, part hand-built | **Needs a pass** | Links opens with nine number tiles (Critical 0 in red, Warning 0 in orange). Citations: five colored count pills, all 0. Outreach: six tiles, five of them zero, then a chip row. Mentions: "0 active queries observed across 0 engines" over six title-only cards. Agent: long wrapping buttons. Analytics: six tiles of dashes. Sites: zero tiles and an empty card. Period chips (7d, 14d, 28d, 30d, 90d) on Monitor, Analytics, Sites. `pages/admin/SEOPage.jsx` |
| PPC | Yes | Small | Campaign cards use "7d ROAS", "CPA", "CTR". Routes, Advisor, Services: not seen. |
| Blog | Yes | Clean | Autopilot green is kept on purpose. |
| Newsletter | Yes | Small | "No campaigns yet." Icons on Import and Export. |
| Social | Yes | Clean | "Not connected yet". |
| Referrals | Yes | Small | "Submit referral", "Enroll customer". |
| Bids | Yes | Clean | Kit, Builders, Restaurants: not seen. |

### Company

| Section | New admin UI | Anti-slop | What is left |
| --- | --- | --- | --- |
| Staff | Yes | Small | Timesheets: "OT", "RPMH", "Util %". Roster: "All 2, Attention 0, Hiring 0, Inactive 0". Dashboard opens with number blocks above its charts. |
| Agents | Yes (from code) | Not seen | Failure line has its Retry beside it, not under it. |
| Settings | Yes | Small | Icons on Save, "Restore defaults", "Change password". Costs has a caption under each box ("what an hour of your office time is worth"). Example placeholders ("Name — e.g. Termite inspection video"). "3 connected. 0 need attention." Advanced: "0 on. Search finds the 1 not set." System: boxes around plain words. Usage: period chips. |

### Frame and pages off the menu

| Screen | New admin UI | Anti-slop | What is left |
| --- | --- | --- | --- |
| Sidebar, top bar, bottom bar | Yes | Clean | |
| Bell | Yes, hand-built | Small | "Banner alerts for customer texts, schedule changes, and visit updates." `components/NotificationBell.jsx` has 166 hand-set styles. |
| Search, Ask Waves | Yes, hand-built | Clean | `components/admin/GlobalCommandPalette.jsx:117` keeps its own color list. |
| Codes | Yes | Clean | |
| Menu | Yes | Small | Icons on rows. |
| Sign-in, two-step | **Yes, hand-built** | Small | No shared parts at all (48 and 81 hand-set styles). Explanatory lines. "← Back to Customer Portal". `pages/AdminLoginPage.jsx`, `pages/AdminTwoStepPage.jsx` |
| Duplicates | Yes | Small | "Merge into kept", "Merge + keep address", "Not a duplicate". |
| Agent estimate | Yes | Small | A pill ("new"). Example text in a box. "No draft yet". |
| Tool health | Yes | Small | Number tiles. A red-filled alert box inside a card. |
| Walk-up estimates, commercial proposal, mic test | Yes (from code) | Not seen | |

## The parts furthest from the standard

### Complete service, full form

`pages/admin/SchedulePage.jsx:11875` (`CompletionPanel`). The file is not marked as converted, has 2,397 hand-set styles, its own color list (line 334) and 147 hardcoded color values.

- On screen, 94 of 133 parts are styled by hand (pest) and 97 of 142 (lawn).
- The browser's own drop-downs and open-and-close arrow, not the shared ones.
- White outlined buttons ("Generate AI report", "Trace where we sprayed", "Add photos"), a navy chip for the picked area, and tap targets 20 to 36px tall.
- Outline phone, bubble and envelope icons on Call, Text, Email where the rule asks for the green phone and Gmail mark.
- Sentences: "Auto-trace the perimeter on the satellite photo — it renders as the spray map on the customer report." and "Overrides the running timer (0:00) in the recorded duration — use it when the visit wasn't closed out on time. Leave blank to record the timer."
- A yellow box around a warning ("Skip Taurus: yearly count unavailable."). Placeholders that explain ("Optional — anything you noticed (one per line)").

Which Complete form staff get depends on the `GATE_FAST_COMPLETE_*` switches. Their live settings could not be read from here, so this report cannot say how often this form is still the one on screen.

### Edit appointment

`pages/admin/SchedulePage.jsx:2046` (`EditServiceModal`). 107 of 136 parts on screen are styled by hand.

- Rounded blue pill tabs (Services, Address, Time, Notes) where every other screen uses text tabs.
- A "Customer location" pill, date chips, and a card inside a card.
- A red outlined "Cancel appointment", the retired red button look.
- Long buttons: "Save & take payment", "Find open times", "Mark prepaid", "Add discount".
- "Routes this visit's invoice to a builder / property manager instead of the customer. Manage payers in Finance → Payers."
- Fillers: "No cards on file", "No appointment history", "then auto-extends".

### Fast Complete sheets

Pest, lawn, termite, inspection, trapping, mosquito, tree and shrub. Built from the shared parts.

- Done December 28 (#11808): section titles are in sentence case. They printed in capitals ("LAWN PHOTOS", "TREATMENT ZONE MAP", "NOTICE POSTED?").
- Done December 28 (#11808): the red button on the discard step is gone, and Cancel, Skip, Keep, Remove and Discard are plain words. The first version counted 32 white outlined buttons across 17 files: see [Corrections](#corrections). Still `secondary` in the code on December 31 and not a choice: the − and + steppers on the wrap-up step (`components/tech/FastCompleteWrapUp.jsx`). Not checked on screen.
- Captions: "Draft saved on this device" is still in `components/tech/FastCompleteParts.jsx`. "Automatic (recommended)" and "Outline (optional)" are no longer in the code. The long explanatory paragraph on the pest sheet for office users was not looked at again.

The sheets were not opened again for this update, and they have changed a good deal since December 28.

### Estimate builder

`pages/admin/EstimateToolViewV2.jsx` (Quotes, + Estimate, Details). Built from the shared parts. The code scan counts 66 dashes and 76 sentences in screen text, the most of any file outside Schedule.

- Title Case labels and buttons: "Customer Lookup", "Property Data", "Home Sq Ft", "Services to Quote", "Recurring Programs", "Property Lookup", "Clear All", "Generate Estimate", "Select Services to Get Started".
- Captions under controls: "Whole-parcel total. Corrects a wrong lookup count (e.g. a single condo unit read as the whole building) when saved as verified.", "Customer sees a Recurring / One-time toggle for pest-only recurring estimates…", "Applies after bundle/WaveGuard discounts… Re-click Generate Estimate to recalculate.", "Save the estimate to attach site walkthrough photos."
- "(optional)" in a heading, "e.g. Military, Referral" in a box, dashes inside choices ("No — business hours", "— None —").
- Two rows of tabs stacked (Quick, Details, then Customer, Services, Pricing, Review). "No one is selected yet." in a blue box.

### Dashboard › Business

`pages/admin/dashboard/sections/*.jsx`, `pages/admin/dashboard/KpiTile.jsx`. Built from the shared parts, but on the look from before the chart rule of December 28.

- Tiles that are a bare number or a ring: "Active Customers 725", "Lead → Booked 50%", "Job Margin 55%", "Collection Rate 90%", "AR Days 12d", "Autopay Coverage 40%".
- Title Case labels throughout.
- A dash with "unavailable" under it where a number failed ("Google Reviews", "Unsent Drafts").
- Nine period buttons in a row on desktop (This week, This month, This quarter, This year, 1 day, 7 days, 30 days, 90 days, Custom). The rule allows one period drop-down.

## The same leftover on many screens

| Leftover | Where it shows | One cause |
| --- | --- | --- |
| "Unavailable" printed on each chart card when a read failed | Done December 28 (#11774). It was Quotes › Dashboard and Dashboard › Overview, not every section Dashboard: see [Corrections](#corrections). "Loading" and "No data yet" still show on a card with nothing to draw | `pages/admin/dashboard/key-numbers.js` (`blankSlide`, `readable`) |
| Raw server text after the red line ("HTTP 404", "List failed (404)") | Inventory, Equipment, PPC, Compliance, Documents, Services, Message templates, Schedule pop-ups | Each screen prints the error it was handed |
| One failure said more than once | Brief (three ways), SOPs (six lines). Done December 28 (#11774): Quotes Dashboard (a line and nine cards) | |
| Number tiles and rows of zeros | SEO, Reviews, Dashboard › Business, Deliverability, Taxes, Banking, Tool health, Schedule month, filter counts in Inventory, Compliance, Staff | |
| Icons on action buttons, or outline icons where a brand mark exists | Record check, Refresh, Export, Import, Save, Restore defaults, Change password, Ask a question, More actions; Call, Text, Email in Complete service; Reviews pipeline; contract requests | |
| Buttons longer than one word, or in Title Case | Schedule pop-ups, estimate builder, Taxes, SEO Agent, Duplicates, Documents | |
| A row of choices outside Filters | Messages, Dashboard › Business, SEO, Reviews pipeline, contract requests, Prospects, Roster, Settings Usage | |
| Examples in boxes, "(optional)", dashes, "none yet" fillers | Block time, Settings, estimate builder, Complete service, customer record, Knowledge | |
| Retired white and red buttons | Fast Complete family: done December 28 (#11808). The first count, 32 of the 46 uses left in the code, included answer choices that stay white: see [Corrections](#corrections). Ten of the rest are on customer booking pages, which this audit does not cover | |

Why small text does not show: `components/admin/adminTypography.css` raises anything under 14px to 14px and turns off capitals set by class across the admin app. No screenshot showed text under 14px. The code still asks for smaller text in many files (85 places in the SOPs tab, `pages/admin/ProtocolReferenceTabV2.jsx`), so those files lean on that one stylesheet.

## Old code no longer on screen

`pages/admin/EstimatePage.jsx:162` (`FollowUpModal`) and `:306` (`DeclineModal`) are the old-look pop-ups. Nothing imports them; the new ones live in `components/admin/EstimateModalsV2.jsx`.

## Words on staff screens

Checked December 31 against the screen-wording rule (`better-microcopy`, [decision](../design/decisions/2026-12-30-words-match-what-the-code-does.md)): do the words say what the tap does? Office and technician screens only. Read in the code, and in the screen text saved on December 28. Only the one screen that changed was opened again.

**Most staff screens already follow the rule.** Seven wording pull requests merged on December 30 (#12098, #12108, #12109, #12125, #12161, #12165, #12199), with three passes on the screen rules (#12281, #12285, #12292). This check fixed one question and found the leftovers listed below.

| Read | In the code | Result |
| --- | --- | --- |
| Questions asked through the shared confirm pop-up | 111 calls | All were read. Most say what else happens. Three that only name the thing were followed into the server: it refuses to delete equipment that has records, or a lead source that has leads. The third, a maintenance entry, did not say enough and is fixed. The other short ones were not followed. |
| "Something went wrong" | 2 | The screen a staff page shows when it crashes, which also shows the error and a Reload button. And a last-resort line on a hiring offer, shown only when the server gives no reason. |
| "unknown error" | 12 | Last-resort lines of the same kind. |
| Lines that say only that something failed, such as "Save failed" or "Action failed" | 153 | Read as lines, not followed. Most are a status word on a row, give the reason after the words, or show only when the server gives no reason. Twelve always show the same line: the first item below. |
| Delete requests | 84 | A script found a question in the 25 lines above 41 of them; those were not read. About a third of the other 43 were read. Most of those ask in a pop-up or where they are called. Three that act at once are listed below. |
| Screen text saved on December 28 | 743 captures | Scanned for stored-data words, vague errors, filler and vague buttons. A word in a capture can be my own sample data, so each item below was checked in the code. |

**Fixed.** Equipment › Maintenance: deleting an entry that belongs to a schedule now adds "Its schedule's next due date is worked out again without it." The server counts the schedule again (`deleteMaintenance` in `server/services/equipment-maintenance.js`), and the question did not say so. Technicians cannot edit or delete entries, so their view is the same as before.

**Found, not changed:**

- **Messages › Triage and Messages › Portal say only that something failed.** Twelve lines. Both lists say "Failed to load." Triage also says "Action failed. Try again." after five actions, and "Accept failed", "Apply failed", "Confirm failed" or "Save failed" after five more. Outside a few named cases these drop the server's reason, so a tap the server refuses reads the same as an outage. Each action has to be followed into the server before its line is reworded.
- **Three deletes ask nothing first:** Remove on a time-off entry and Clear on a pay credit (Payroll), and Remove on a backlink target (SEO). Contract rule 2 asks for a confirm step on a destructive action. Adding one changes how the screen works, so it is not a wording fix.
- **Messages › Templates › Issues shows names as stored:** the template key, the problem kind (such as `missing_payload`), an id for what sent it, and the record type and id. Deliverability's counts show each status as stored (such as `spam_report`).
- **Autopilot's review lists failed checks by their stored names** after "Hard" and "Soft".
- **Removing a recap clip says nothing when it fails.** Both the stop's clip tool (`pages/tech/TechRecapCapture.jsx`) and the old Complete form (`RecapCapture` in `pages/admin/SchedulePage.jsx`) ignore the error.

Not covered: customer and job applicant screens, where new wording waits for the owner's yes. Whether a message shown after a save matches what the server did (sent, queued, saved) was not traced.

## Where to start

A suggestion, in order of what staff see most.

1. Complete service and Edit appointment (`SchedulePage.jsx`). Read the Fast Complete switches first: if the sheets are live for every visit kind, the old Complete form may be rarely seen.
2. Dashboard › Business onto chart headlines.
3. SEO and Reviews clutter. The estimate builder's captions and labels.

Done December 28, and off this list: the chart cards (#11774) and the Fast Complete titles and buttons (#11808).

## Limits

- Sample data only. Zeros in the sample are zeros I made up; the finding is that the screen shows a tile or a count for them.
- Where a screen printed "Unmatched synthetic fixture" after a red line, those words came from the test setup. The finding is that the screen prints whatever text follows.
- Not seen with data: Schedule's Board, Follow-ups, Truck, SOPs, Gates, Reports; Messages' Calls, Routing, text templates, Automations; Services; PPC's Routes, Advisor, Services; Bids' Kit, Builders, Restaurants; Agents; Newsletter's Subscribers, Events, Automations; Referrals' Settings; walk-up estimates. Not opened: the commercial proposal page and the mic test.
- Dark mode was sampled on Schedule's pop-ups, Dashboard, the customer record, the estimate builder, Reviews and SEO. All held up. The technician view was sampled on Schedule and Menu.
- No real phone was used. Live switch settings were not read.
- Counts from the code scan are pattern matches. They rank files well; they are not exact, and they are not counts of screens. Two were written up as if they were: see [Corrections](#corrections).

## Files still built by hand

81 of 869. "Styles" is the number set by hand in the file.

**Not reached from Schedule (15)**

| File | Styles | Section |
| --- | --- | --- |
| `components/NotificationBell.jsx` | 166 | Bell |
| `pages/admin/TaxPage.jsx` | 160 | Taxes |
| `pages/admin/EstimatePage.jsx` | 125 | Quotes (shared helpers; two unused pop-ups) |
| `pages/admin/AdminInvoicesPage.jsx` | 120 | Invoices |
| `pages/AdminTwoStepPage.jsx` | 81 | Sign-in |
| `components/admin/GlobalCommandPalette.jsx` | 77 | Search, Ask Waves |
| `pages/admin/EquipmentMaintenancePage.jsx` | 76 | Equipment |
| `pages/admin/SEOPage.jsx` | 70 | SEO |
| `components/admin/PestProductionDiagnosticsPanel.jsx` | 64 | Estimate builder |
| `pages/admin/EquipmentPage.jsx` | 55 | Equipment |
| `pages/AdminLoginPage.jsx` | 48 | Sign-in |
| `components/admin/CashForecastTab.jsx` | 33 | Banking |
| `components/AdminLayoutV2.jsx` | 28 | Frame |
| `components/admin/KnowledgeGapPrompt.jsx` | 23 | Frame |
| `components/admin/misting-designer/MistingLayoutParts.jsx` | 21 | Estimate builder |

**Reached from Schedule (66), largest first**

| File | Styles |
| --- | --- |
| `pages/admin/SchedulePage.jsx` | 2,397 |
| `components/schedule/CreateAppointmentModal.jsx` | 668 |
| `pages/admin/ProjectsPage.jsx` (customer report preview) | 177 |
| `components/schedule/MobileAppointmentDetailSheet.jsx` | 122 |
| `components/tech/TechTreatmentZoneModal.jsx` | 105 |
| `pages/tech/TechRecapCapture.jsx` | 97 |
| `components/schedule/NoteBoxPhotos.jsx` | 85 |
| `components/schedule/BillingLaneCard.jsx` | 82 |
| `components/schedule/CompletionPricingCard.jsx` | 77 |
| `components/tech/LawnPreSprayPhotoCard.jsx` | 71 |
| `components/tech/techEstimateParts.jsx` | 71 |
| `components/schedule/MobileServiceEditModal.jsx` | 63 |
| `components/schedule/OpenTimesBox.jsx` | 62 |
| `components/schedule/EstimateProvenanceCard.jsx` | 61 |
| `components/tech/TechEstimateSheet.jsx` | 57 |
| `components/ConsultationOutcomeSheet.jsx` | 52 |
| `components/schedule/BlogPostPicker.jsx` | 48 |
| `components/schedule/MobileCheckoutSheet.jsx` | 46 |
| `components/schedule/PrepaySwitchSheet.jsx` | 46 |
| `components/schedule/TimeGridDay.jsx` | 43 |

The other 46 have 12 to 41 each: `components/admin/MixParts.jsx`, `components/visit/visitCardParts.jsx`, `components/admin/VisitProtocol.jsx`, `pages/tech/VisitTextsSection.jsx`, `pages/tech/HomeNoteSection.jsx`, `components/visit/CustomerInfoCard.jsx`, `components/brand/CustomerDialogHost.jsx`, `components/schedule/JobCardLawnGrass.jsx`, `components/tech/LawnFindingPicker.jsx`, `components/estimate/AppShowcaseCard.jsx`, `components/tech/TechPriceRaiseCard.jsx`, `components/schedule/BeforeYouGoBox.jsx`, `components/admin/StopLookFor.jsx`, `components/schedule/VisitAgreementBanner.jsx`, `components/schedule/MobileDispatchList.jsx`, `components/schedule/ServiceSearchResults.jsx`, `components/admin/AreaAddOnFields.jsx`, `pages/tech/PastVisitsSection.jsx`, `components/tech/TechMyEstimates.jsx`, `components/schedule/JobCardLawnTreatment.jsx`, `components/StationMarkingControls.jsx`, `components/billing/SaveCardConsent.jsx`, `components/schedule/TimeGridDays.jsx`, `components/schedule/NearbyPropertyVisitsNotice.jsx`, `components/schedule/LawnPlanChecks.jsx`, `components/schedule/OnSiteContactRow.jsx`, `components/BiometricGate.jsx`, `components/dashboard/chartPrimitives.jsx`, `components/schedule/CallBookingConflictNotice.jsx`, `components/schedule/SlotConflictNotice.jsx`, `components/admin/StopSheet.jsx`, `components/schedule/ArrivalAlertHeader.jsx`, `components/schedule/InlineReminderCard.jsx`, `components/brand/BackToAccount.jsx`, `components/schedule/ScheduleAccess.jsx`, `components/schedule/SeriesMoveNotice.jsx`, `pages/tech/DoOnSiteSection.jsx`, `components/schedule/PrepaidYearBox.jsx`, `components/admin/StopDocument.jsx`, `components/schedule/CancelCallNotice.jsx`, `components/admin/ProductName.jsx`, `components/schedule/JobCardRoachKind.jsx`, `components/visit/ContactRequestReview.jsx`, `pages/tech/CustomerAskedSection.jsx`, `components/tech/InspectionPdfPreviewButton.jsx`, `components/schedule/MobileServicePickerSheet.jsx`.

Some of these are hand-built on purpose: the Schedule grid keeps its route colors, and `ProjectsPage.jsx` draws a preview of the customer's report in the customer look.
