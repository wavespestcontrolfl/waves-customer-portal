# Fewer clicks: where the admin portal can lose a click

December 26, 2026. Rule: [Fewer clicks](../design/admin-ui-consistency-contract.md). From reading the code, not from usage data; "how often" is an estimate. Live switch settings were not checked. Paths are under `client/src/`. Clicks are now → after.

Done: the usual mix on the pest Complete sheet, 1 → 0 ([decision](../design/decisions/2026-12-26-the-usual-mix-is-already-there.md)).

Done December 27: New appointment technician, Alerts, the lead's asked-for time, and tree and shrub products. Owner said to leave as they are: Customer Activity records, Customer contacts, the lead transcript, and the mixing order ([decision](../design/decisions/2026-12-27-four-screens-lose-a-tap.md)).

**Do not work from the lists below.** On December 28 the owner said the rule means clicks to get somewhere, not drop-downs or closed sections ([decision](../design/decisions/2026-12-28-fewer-clicks-means-getting-there.md)). Most rows below are closed sections.

## Clear to do: small, no owner ruling against it

| Screen | What goes away | Clicks | How often | Where |
| --- | --- | --- | --- | --- |
| New appointment | Auto / Choose before the technician list | 3 → 2 | daily | `components/schedule/CreateAppointmentModal.jsx:7462` |
| New appointment | + Service only shows a search box | 1 fewer | weekly | same file, `:7110` |
| Lawn stop, Protocol, Tank | Mixing order is closed | 2 → 1 | daily | `pages/admin/SchedulePage.jsx:7082` |
| Block time | X after it has saved | 1 fewer | weekly | `components/schedule/ScheduleBlockModal.jsx:170` |
| Alerts | "…" hides the full text, Explain and Full report | 2 → 0 or 1 | daily | `components/admin/AdminBellActions.jsx:66` |
| Customer, Activity | A row opens to a link instead of the item | 2 → 1 | daily | `components/admin/Customer360Activity.jsx:49` |
| Customer, Activity | Visit records are closed twice | 2 → 0 | daily | `components/admin/Customer360ProfileV2.jsx:5584`, `:1910` |
| Customer header | Contacts is closed | 1 → 0 | daily | same file, `:5011` |
| Leads, open lead | Transcript and linked visits are closed | 1 → 0 each | daily | `pages/admin/LeadsTabs.jsx:669` |
| Leads, + Lead | Property details are closed | 1 → 0 | weekly | same file, `:1719` |
| Leads, Book | Preferred time is known but not filled in | 2 or 3 → 0 | weekly | `lib/leadAppointmentDraft.js:73` |
| Quick estimate | New customer opens on hidden name boxes | 2 → 1 | weekly | `components/estimates/EstimateTalkPanel.jsx:49` |
| Invoices, Record check | Ticking the only open invoice | 1 fewer | weekly | `components/admin/RecordCheckDepositModal.jsx:174` |
| Invoices | Checks waiting to be deposited are closed | 1 → 0 | weekly | `components/admin/CheckDepositsSection.jsx:70` |
| Banking | Form for a payout to match is closed | 1 → 0 | weekly | `pages/admin/BankingPage.jsx:249` |
| Dashboard, Business, phone | Cards are closed | 1 → 0 each | weekly | `pages/admin/dashboard/FoldCard.jsx` |
| Services, Mixing, Calculator | Product details are behind a button | 1 → 0 | weekly | `pages/admin/ProtocolReferenceTabV2.jsx:1438` |
| Recruiting | Each message is behind Show | 1 → 0 each | when hiring | `pages/admin/RecruitingPage.jsx:261` |
| Documents, Forms | Overdue drafts are named, not listed first | 1 → 0 | weekly | `pages/admin/ProjectsPage.jsx:1431` |
| PPC, Services | Funnel and sources is closed | 1 → 0 | weekly | `components/admin/AdsFunnelAttributionCard.jsx:98` |
| Compliance, Equipment | Totals are closed | 1 → 0 | weekly | `components/admin/CompactStatSummary.jsx` |

## Clear to do: more work

| Screen | What goes away | Clicks | How often | Where |
| --- | --- | --- | --- | --- |
| Specialty Complete sheets | Change beside an answer that is still empty | 2 → 1 per answer | weekly | `components/tech/FastCompleteReport.jsx:634`, `:765` |
| Customers list, desktop | "…" hides Call, Message and Email | 2 → 1 | daily | `components/admin/CustomerDirectoryTable.jsx:102` |
| Messages, Promises | No Call or Text on the row | 2 → 1 | daily | `pages/admin/OwedTabV2.jsx:484` |
| Search | Customers, Visits and Quotes searched apart | 1 fewer | daily | `components/admin/AdminPageFinder.jsx:24` |
| Board, job pop-up | Save after picking a technician (first check whether assigning texts the customer) | 3 → 2 | daily | `components/dispatch/JobDrawer.jsx:405` |
| Recovery | Create draft, Open draft, Send, Send | 4 → 2 | weekly | `pages/admin/BillingRecoveryPage.jsx:469` |
| Staff, Approvals | Each technician's days are behind Details | 1 → 0 each | weekly | `pages/admin/staff/ApprovalsTab.jsx:410` |
| Equipment | A due task cannot be recorded from its alert | 4 → 2 | monthly | `pages/admin/EquipmentMaintenancePage.jsx:355` |

## Needs the owner's yes

| Screen | Change | Clicks | Why it waits |
| --- | --- | --- | --- |
| Tree and shrub Complete | Open on this month's products | 1 or more → 0 | They go on the application record, and the sheet was built to assume nothing. `components/tech/FastCompleteTreeShrubSheet.jsx:192` |
| Edit appointment | Open times show at once | 1 → 0 | Each opening pays for a Google road lookup. `pages/admin/SchedulePage.jsx:2336` |
| Phone Menu | Groups start open | 3 → 2 | Owner chose closed, 2026-12-01. `pages/admin/MorePage.jsx:93` |
| Invoice, Payment | Opens on the payment form | 5 → 4 | Changes the 2026-12-23 three-button ruling. `components/admin/InvoiceRowActions.jsx:11` |
| Quick estimate | Visits a year show in the row | 2 → 1 | Changes the 2026-12-24 quick estimate ruling. `components/estimates/EstimateTalkPanel.jsx:88` |
| Reviews | The saved draft is already in the reply box | 2 → 1 | One tap would then post to Google. `pages/admin/ReviewsPage.jsx:361` |
| Contracts | Start dates open on today | 1 → 0 each | Agreement and bond dates go to a customer. `pages/admin/contractSendFields.js:58` |

## Check first

A technician who taps New customer on the walk-up quick estimate may get no name boxes: the button that shows them is office only (`pages/admin/EstimateToolViewV2.jsx:6806`). Not confirmed in the running app.

## Not covered

Schedule's Follow-ups, Truck, Gates, Reports and Scoreboard tabs; inventory Vendors; Payroll, pay stubs, Taxes returns; Bids; template and email automation editors; most of SEO; Settings integrations. The mosquito, termite, rodent and lawn re-service Complete sheets were searched for buttons, not read through.
