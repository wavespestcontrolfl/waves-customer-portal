# One home for each fact

Owner, 2027-01-01, on a plan of eight steps: "Yes." Step 2: GPS minutes, drive times, amounts owed and visit counts each have one source, and chats, texts and the phone agent all use it.

Before you write a sum, a count or a distance, find the fact here and call its home. Before you ask Adam for one, use the look-up. `server/tests/one-home-per-fact.test.js` fails when a name here is gone, or when a file gains its own copy of a drive or a visit count. `server/tests/billing-rule-home-ratchet.test.js` does the same for the money rules.

| Fact | In code | Look-up for a chat |
| --- | --- | --- |
| Minutes away, truck on its way | `calculateBoundedTrackingEta` and, with no paid call, `straightLineEta` in `server/services/customer-tracking-eta.js` | `get_truck_status` |
| When each later stop is reached today | `loadLiveArrivals` in `server/services/scheduling/live-arrivals.js` | `get_schedule_view` |
| Drive between two planned stops | `driveMin` in `server/services/auto-dispatch/geo.js` | `get_schedule_view` |
| Drive a visit is costed with when no trip matches | `DEFAULT_DRIVE_MINUTES_PER_STOP` in `server/services/job-costing.js` | `read_pricing_config` shows the 20 minutes prices use: another number, on purpose |
| Hours the customer was told | `withToldRanges` in `server/services/scheduling/told-window.js` | `get_schedule_view` |
| Minutes really spent at a stop | `resolveVisitTimeOnSite` in `server/services/visit-time-on-site.js` | `get_customer_visit_gps_proof` |
| Minutes planned for a stop | `plannedWorkMinutes` in `server/services/scheduling/planning-minutes.js` | `get_schedule_view` |
| Size of a home and lawn | `attachPropertySizing` in `server/services/property-sizing-sync.js` | `get_customer_detail` |
| What a customer owes | `openBalanceSummary` in `server/services/open-balance.js` | `get_customer_billing` |
| What a finished visit bills | `completionInvoiceAmount` in `server/services/billing-lane.js` | `get_visit_prices` |
| Who pays the invoice | `resolveForInvoice` in `server/services/payer.js` | `get_customer_billing` |
| What a card is charged | `computeChargeAmount` in `server/services/stripe-pricing.js` | `get_invoice_detail` |
| What a customer has paid in all | `LIFETIME_REVENUE_SQL` in `server/services/customer-lifetime-revenue.js` | `get_customer_detail` |
| How many visits a customer had | `VISIT_COUNT_SQL` with `COMPLETED_RECORD_SQL` in `server/services/customer-visit-history.js` | `get_service_history` |
| A calendar date from the database | `dateOnlyString` in `server/utils/date-only.js` | |

**Two numbers that look alike:** minutes away is for a truck already moving. The drive between two planned stops adds the time to park and set off. Do not use one for the other.

**A new fact:** add its row in the same pull request.
