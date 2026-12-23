# Customer workspace

[Customers](../../client/src/pages/admin/CustomersPageV2.jsx) opens the directory at `/admin/customers`. Selecting a record sets `customerId`. Preserve the selected list and search when returning through All customers. Older links with `tableControls=0`, `customer360=workspace` or `customer360=overlay` open the same directory and full-page record.

Phone and desktop share the [New customer dialog](../../client/src/components/admin/NewCustomerDialog.jsx). Opening `/admin/customers/new` shows that form directly. Cancel returns to the directory. A successful save opens the returned customer ID. Keep any prefilled details and show a failed save in the open form.

## Opening and leaving a record

- `?healthRisk=at_risk` opens the Risk list. Keep the list when adding or removing `customerId`. A fresh link to the bare directory must clear the previous link’s list.
- Read the selected ID from the URL on refresh and Back/Forward. Guard unsaved work before leaving its owner, including a change to another customer. Cancel obsolete questions and ignore late responses. A saved URL restores selection only.
- Use the [admin UI contract](admin-ui-consistency-contract.md) for headers, sliders, search, actions and role checks. Use the [shared catalog](../../client/src/pages/admin/_DesignSystemPage.jsx) for working control examples.

## Profile and actions

The [profile header](../../client/src/components/admin/Customer360ProfileV2.jsx) keeps the customer name, status, contact details and one scrollable row of customer actions. The WaveGuard tier is the shared [shield](../../client/src/components/admin/TierShield.jsx), and a status shows only when the customer is not simply active. Text needs a phone number. Admins can book an appointment, create an estimate, open invoices or edit the customer. Call and Send link require a phone number. Show Ask when available. Preserve the customer ID and contact and address prefill on Create estimate.

Use [Customer360Sections](../../client/src/components/admin/Customer360Sections.jsx) for the ordered, scrollable section row. Omit restricted sections and their data for technician logins.

| Section | What belongs here |
| --- | --- |
| Summary | What needs attention (a waiting reply, the balance, alerts), next visit, access and notes, last message and visit, then discounts and referral. Each fact appears once; membership and "Customer since" stay in the header |
| Activity | Searchable timeline, messages, permitted calls, notes, service history and photos |
| Billing (admin only) | Invoices, payments, saved methods, account credit and historical estimates |
| Property | Property details, service information and site notes |
| Contacts | Contact information and permitted reminder, recipient and billing routing controls |
| Documents (admin only) | Contracts, authorizations, supporting documents and history |

Keep the full timeline in Activity. Respect saved recipient preferences and the existing permission checks on each action.

## Messaging and unread count

Message opens a customer-specific drawer with the conversation and existing Messages composer. The summary and header open this same drawer. Fixed recipient, business-line context, image attachments, AI draft/rewrite, dictation, link insertion, delayed sending, and draft retention across section changes stay in that implementation. Changing customers resets the composer. Immediate sends clear only after provider acceptance; suppressed sends retain the draft. The existing scheduler does not support scheduled MMS and explains this without dropping the text or images.

The badge counts unread conversations, matching the global Messages badge's unit. The existing admin-only `/admin/communications/unread-count` endpoint now accepts an optional validated `customerId`; its default global response is unchanged. The query retains inbound/SMS/unread and internal-phone exclusions. Opening the customer conversation captures a fresh read boundary and all of that customer's conversation IDs, including older threads outside the displayed message limit. The existing `/messages/read` writer clears inbound SMS through that boundary and refreshes badges after acknowledgment; later arrivals remain unread. Failed polls retain the last confirmed count, and late requests cannot overwrite a newer refresh or another customer's state. Technicians do not request admin-only counts or see the Billing section.

The Activity feed includes only recorded lifecycle timestamps and preserves message bodies. Legacy calls absent from unified messages remain visible without duplicating mirrored calls; call entries link to the existing Calls view for transcript and audio. Optional sources that cannot be read are disclosed in the feed. Billing summaries reuse the existing self-pay open-balance resolver and report an unavailable state when completeness cannot be established.

## Financial and document continuity

Historical estimates display stored monthly, annual recurring, and one-time quote amounts alongside recorded recurring per-application values. Different service cadences are never combined into a per-application total. Missing values remain “Not recorded”; the UI does not reprice historical estimates.

Contract history cards retain statuses, dates, audit events, and existing actions. Auto Pay setup, document creation, full terms/signature preview, and authorization history remain expandable. Collapsing a section preserves its draft inputs.

`AdminInvoicesPage.jsx` still owns invoice creation/editing, send/resend, PDFs, attachments, payment/delivery history, saved-method charges, recorded payments, account credit, payment plans, and void/reverse workflows. The Invoices action and Billing section link to that workflow. Invoice references select the individual invoice. Stripe and pricing decisions remain in their authoritative services.

## Directory health and retention

Only Directory appears in the Customers header. Old Map (`?view=map`) and Opportunities (`?view=intelligence`) links resolve to Directory: both views were removed (owner 2026-12-21). Keep the lists (All, Active, Leads, Owes, Risk, Past) and the search together below the header. There is no Filters button (owner 2026-12-23). Previous `?view=health` links resolve to Directory. Each name carries the recorded numeric score in a circle, using the existing green/amber/red score bands. A recorded zero remains zero; missing scores display a dash. The office search understands tier, card, house note, last visit, health grade and risk words. List and count queries apply the same predicates before pagination.

The directory replaces health and retention charts, aggregate cards, and the separate Health tab. Technician list responses and membership filtering continue to exclude private health, retention, and billing information.

## Verification

Use the [admin UI checks](../development.md#admin-ui-checks) for shared controls. Exercise the customer workflow separately with fictional records and intercepted requests.

1. Open each linked filter, select a record, reload, navigate Back and Forward, then return to the directory. Check the selected record, filters and list state. Try the older links and verify the record opens once with no overlay. Check cancel, failed save and successful creation from `/admin/customers/new`.
2. Check all six admin sections and the four permitted technician sections. Check restricted responses as well as visible actions. Verify the estimate prefill and individual invoice links.
3. Switch sections with an edit or message draft. Cancel a change of customer and verify the draft stays with its owner. Check successful changes, stale responses, errors and retries.
4. Check focus after closing the message drawer, keyboard navigation, phone scrolling, both themes and page overflow. Check device dictation and the installed iPhone app separately.

The [September foundation acceptance record](admin-foundation-acceptance-2026-09-08.md) and the results below describe earlier builds.

## Shared foundation browser runner

Provision Chromium and WebKit once with `npx playwright install --with-deps chromium webkit`; installing the npm dependencies does not install browser binaries.

`node scripts/qa/customer360-foundation.cjs` runs the actual Customer 360 route with synthetic API fixtures in desktop Chromium and touch WebKit. It also accepts the URL of this worktree's managed frontend. Reports and screenshots are written to `.tmp/design-system/customer360/`; the report identifies its source checkout and records the run outcome. The shared font loader must succeed before captures. Failures retain a failed report while browser and preview-server cleanup are attempted.

The foundation composition source `29193ab937e71caebb3081fc39e8045763ec667b` passed the production build and full browser flow: directory edit, workspace navigation, retained edit state, message drafts, Quick Links Escape/focus return, message-drawer focus return, and the overlay/payer forms. Its composition predecessor passed 162 affected tests; the integrated editor-copy correction passed 18 page tests. Browser fixtures made only synthetic read acknowledgments, with no page errors, unmatched requests or horizontal overflow. These are frontend results; final-head CI and the physical-device check are tracked separately.
