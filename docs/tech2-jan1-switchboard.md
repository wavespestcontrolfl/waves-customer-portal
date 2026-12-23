# Tech #2 Staged Switchboard

What to turn on for Tech #2, and when. Rewritten 2026-12-22. The first version followed a pest-only split that the owner replaced on 2026-12-04: Tech #2 covers pest, lawn, and tree & shrub, "everything".

| Date | What happens |
|---|---|
| Mon Jan 4, 2027 | First day. Two ride-along weeks with Adam (Jan 4–15). No route of his own. |
| Fri Jan 15 | First payday |
| Mon Jan 18, 2027 | First solo route, Mon–Thu |

Switch states below were read in production on 2026-12-22. Read them again before acting: Settings -> Advanced -> Features. Change them in Railway outside the restart blackout windows (`3:50–4:20 AM ET`, `8:40–9:40 AM ET`, Mon `6:40–7:15 AM ET`). Every step is `$0/mo` except the paid items named in the hold list.

## Do not turn on: `GATE_SERVICE_LINE_MAP`
It was removed from production on 2026-12-14. It sends each service to one named technician. The live map (`service_line_techs`) names only Adam, with no gap technician, on all six lines, so `live` would drop every Tech #2 opening from new bookings. With it off, any bookable technician can be offered any service he is not switched Off for. `GATE_TERRITORY_ROUTING` reads `true` but acts only through this map, so it does nothing now.

If a split by service is ever wanted again, fill the map first, then run `shadow` before `live`.

## Already on, leave on
- `GATE_AUTO_DISPATCH_FULL_DAY_REPACK`, `GATE_SHARED_ARRIVAL_WINDOWS`
- `GATE_TECH_WORK_DAYS`, `GATE_TECH_JOB_TYPE_CHECKS`, `GATE_AUTO_DISPATCH_KEEP_TECH`, `GATE_UNASSIGNED_VISIT_GUARD`
- `GATE_TECH_OUT_REDISTRIBUTE`, `GATE_TECH_REWARDS_SCOREBOARD`
- `GATE_PAYROLL`, `GATE_PAYROLL_PAY_LINES`
- `GATE_WALKUP_TECH_ESTIMATE` (also needs "Can create estimates" on his Team row)

## Before the First Sign-In (Access Limits)
Both access gates already read `true`. Confirm they still do before Tech #2 gets a working login. Each is off unless set to exactly `true`.
1. **Create the login with the `technician` role.** An `admin` login skips every limit below.
2. **Review [the technician route list](technician-reachable-routes.md), then confirm `GATE_STAFF_DEFAULT_DENY=true`.** A technician login then reaches only the approved list and gets a 403 on every other staff route. While it is off, the list only logs what it would have refused.
3. **Confirm `GATE_TECH_LOGIN_PRIVACY=true`.** Customer alerts and promises then reach a technician only for customers on their own route. While it is off, they can include other customers.
4. **Check it:** sign in as the technician (or use Field view on an admin phone) and confirm Schedule, Messages, Customers, Inventory and Today load.

## Jan 4 (First Day, Ride-Along)
- **Leave "Can be assigned field work" off** on his Team row until Jan 18. It keeps him out of booking slots and auto-dispatch.
- **Work days:** Mon–Thu on his row. Leave Adam's blank, which means any day.
- **Capabilities** (Team tab): leave General pest, Mosquito, Lawn / tree & shrub, Rodent and Termite / WDO on. Mark a line *Qualified* once Adam has seen him do it. A job title with "Pest" in it and no lawn or tree word starts lawn and exclusion Off, so check both.
- **Rodent exclusion stays Off for now.** The 2026-12-04 ruling names pest, lawn and tree & shrub. It does not name rodent sealing, the first rodent visit or Arborjet palm injection, so those stay with Adam until he says otherwise. Arborjet has no switch of its own (it sits in the lawn line), so check those visits by hand.
- **WDO inspections** need the license category first.
- `GATE_COMMISSION_SOLD_BY=true` records who sold each estimate. A seller cannot be added after the customer accepts. It pays nothing by itself.
- `GATE_TECH_SHIFT_HOURS=true`, then fill in his shift hours. It keeps bookings inside them and lets the app remind him to clock in.

## Before Jan 15 (First Payday)
Verify Tech #2's Team row and Mercury API key, and verify expected pay lines on a draft pay run before finalizing the first paycheck:
- `GATE_PAYROLL_PRODUCTION_SHARE=true` (hourly vs production-share weekly pay calculation).
- `GATE_PAYROLL_COMMISSION_LEDGER=true` (new-sale commission tracking on collected recurring accounts).
- `GATE_PAYROLL_MERCURY_STATUS=true` and `GATE_PAYROLL_MERCURY_PAY=true` (after `MERCURY_API_KEY` is set and tested).
- `GATE_PAYROLL_REVIEW_BONUS_IMPORT=true`.
- `GATE_PAYROLL_FAMILY_EMPLOYEE=true` (only if applicable for January payroll).

## Jan 18 (First Solo Day)
Set these in one Railway update, then tick "Can be assigned field work" on his Team row:
- `GATE_MULTI_TECH_CONFIRM=true` gives each technician his own hours. While it is off, one technician's visit blocks the other's same hour, and office "Auto" can save a visit with no technician.
- `GATE_ESTIMATE_SLOT_ONE_PER_HOUR=true` shows each estimate time once instead of once per technician.
- `GATE_MULTI_TECH_TEXT_TIMES=true` makes times offered by text follow each technician's route.
- `GATE_TECH_OUT_AUTO_MOVE=true` lets the office move confirmed stops to the other technician when one is out.

**Moving existing visits to him:** nothing above does it, because `GATE_AUTO_DISPATCH_KEEP_TECH` keeps each visit on its technician. `ops/agents/second-tech-handover.js` still follows the old split: it moves general pest, rodent, mosquito and termite series and refuses lawn, tree & shrub and exclusion. Update it for lawn and tree & shrub before using it to build his route.

## Hold Until the Owner Approves
- `GATE_DYNAMIC_SALES_LADDER` (5–15% sales commission ladder, owner flip only): decide before Jan 1. While it is off, a checked sale accepted on or after Jan 1, 2027 locks a flat 5%, and existing sales never reprice. Flip it only after the shadow checks pass, the annual prepayment split is reconciled, and the written start date and notice reference are saved in `tech_rewards.sales_pilot` (see "Commission pilot" in `docs/gates-and-env.md`).
- `GATE_TECH_ESTIMATES`: off until paid property-lookup spend is explicitly approved for Tech #2 field quoting.
- `GATE_TECH_BILLING`: off until the owner turns it on and ticks "Can handle billing".
- `GATE_TECH_TRUCK_PHOTO_CHECK`: paid AI vision spend.
- **Keep off (retired under Offer Letter v11/v12):** `GATE_TECH_REWARDS_MONTHLY_BONUS` and `GATE_TECH_REWARDS_STAY_BONUS`.
