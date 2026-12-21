# Schedule readiness strips

With `GATE_JOB_CARD=true`, Schedule's day
view shows compact Job Card exceptions on desktop and phone. Selecting a strip
opens the appointment's existing Protocol drawer. Short desktop blocks use
the Protocol button's position for an accessible exception icon; larger blocks
and phone rows show text. Completed, cancelled and skipped appointments are
not checked. Week and month views retain their existing presentation.

The page reads batches of at most six unique visit ids through the authenticated
`GET /api/admin/protocols/job-card/readiness?serviceIds=...` route. Each visit
uses the existing Job Card facts, booked plan, product weather verdicts, rig
resolution and unit-aware inventory snapshot. A technician's current assignment
is verified both before and after each build. Failures return an unavailable
check for that visit. A strip carries no contact details, access codes, doses
or vendor prices; its only amounts are company stock (owner 2026-12-21).

The summary skips paragraph generation and its cache write, distributor packs
and rotation copy. It performs no database writes, model calls, scheduling,
ordering or communications. Weather source reads retain the existing NWS/EPA
validation and caches. This stage adds no rate verification or calibration
expiry rule.

Red means look before the visit; grey is a reminder or something unknown
(owner 2026-12-21). When a strip says several things, the red ones come first.
Stock means company inventory, not a truck count, and the
strip names the product:

- `Out of stock: Taurus SC` (red): nothing left.
- `Short: LESCO Crosscheck Plus, 1 fl oz left, needs 2.5` (red): less than the
  visit takes. That is the plan's amount, or for a visit that plans none
  (pest, mosquito) one full 4-gallon backpack at the visit's own mix rate.
- `Low stock: LESCO Crosscheck Plus, 128 fl oz left` (grey): at or under the
  product's low mark, said only when nothing is out or short.

One product shows its amount; two or more are named without amounts.
Conditional unselected products do not create planned shortages. Unknown
quantities remain unverified, and a mix rate that does not convert to the stock
unit leaves only the out and low marks.

A lawn visit whose plan lists nothing says why: `No grass type or lawn size on
file`, `No lawn program for Bahia` or `Visit is at another address` (red). The
grass type and size are entered in the box at the top of the Job tab, which
saves them to the customer's turf profile. `Confirm grass type: St. Augustine`
(grey) is a one-time lawn whose grass came from the estimate and nobody has
checked. Any other plan block still reads `Plan blocked`.

Weather includes the Job Card's planned and conditional products and is said on
the visit day only. An empty exception list is a link to the Job Card, never
permission to apply.

Checks refresh after a schedule change, when returning to the visible page,
and every minute while it is visible. Refreshing clears prior verdicts; late
responses cannot cross schedule snapshots. Each batch has a 30-second client
deadline. A gate-off response hides the strips. Unset `GATE_JOB_CARD` to withdraw
the feature; no records or migrations need rollback.
