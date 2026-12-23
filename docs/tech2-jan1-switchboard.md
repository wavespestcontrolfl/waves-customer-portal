# Tech #2 Staged Switchboard

What to turn on for Tech #2, and when. Rewritten 2026-12-22. The first version followed a pest-only split that the owner replaced on 2026-12-04: Tech #2 covers pest, lawn, and tree & shrub, "everything".

| Date | What happens |
|---|---|
| Mon Jan 4, 2027 | First day. Two ride-along weeks with Adam (Jan 4–15). No route of his own. |
| Wed Jan 13, 5 PM ET | Last moment to approve the first pay run |
| Fri Jan 15 | First payday |
| Mon Jan 18, 2027 | First solo route, Mon–Thu |

Switch states below were read in production on 2026-12-22. Read them again before acting: Settings -> Advanced -> Features. Change them in Railway outside the restart blackout windows (`3:50–4:20 AM ET`, `8:40–9:40 AM ET`, Mon `6:40–7:15 AM ET`). Every step is `$0/mo` except the paid items named in the hold list.

## Do not turn on: `GATE_SERVICE_LINE_MAP`
It was removed from production on 2026-12-14. It sends each service to one named technician. The live map (`service_line_techs`) names only Adam, with no gap technician, on all six lines, so `live` would drop every Tech #2 opening from new bookings. With it off, any bookable technician can be offered any service he is not switched Off for. `GATE_TERRITORY_ROUTING` reads `true` but acts only through this map, so it does nothing now. `GATE_TERRITORY_NIGHT_RUN` also reads `true` and does **not** need the map: once a ZIP in `territory_zips` has a technician, the night run keeps unassigned pest, mosquito, rodent and termite visits there for him alone. No ZIP has one today.

If a split by service is ever wanted again, fill the map first, then run `shadow` before `live`.

## Already on, leave on
- `GATE_AUTO_DISPATCH_FULL_DAY_REPACK`, `GATE_SHARED_ARRIVAL_WINDOWS`
- `GATE_TECH_WORK_DAYS`, `GATE_TECH_JOB_TYPE_CHECKS`, `GATE_AUTO_DISPATCH_KEEP_TECH`, `GATE_UNASSIGNED_VISIT_GUARD`
- `GATE_TECH_OUT_REDISTRIBUTE`, `GATE_TECH_REWARDS_SCOREBOARD`
- `GATE_PAYROLL`, `GATE_PAYROLL_PAY_LINES`
- `GATE_WALKUP_TECH_ESTIMATE` (also needs "Can create estimates" on his Team row)
- `GATE_TECH_CARD_ON_FILE`: charges a saved card, only for his own visit, that day, after he completes it

## Before the First Sign-In (Access Limits)
Both access gates already read `true`. Confirm they still do before Tech #2 gets a working login. Each is off unless set to exactly `true`.
1. **Create the login with the `technician` role.** An `admin` login skips every limit below.
2. **Review [the technician route list](technician-reachable-routes.md), then confirm `GATE_STAFF_DEFAULT_DENY=true`.** A technician login then reaches only the approved list and gets a 403 on every other staff route. While it is off, the list only logs what it would have refused.
3. **Confirm `GATE_TECH_LOGIN_PRIVACY=true`.** Customer alerts and promises then reach a technician only for customers on their own route. While it is off, they can include other customers.
4. **Check it:** sign in as the technician (or use Field view on an admin phone) and confirm Schedule, Messages, Customers, Inventory and Today load.

## Jan 4 (First Day, Ride-Along)
- **Leave "Can be assigned field work" off** on his Team row until Jan 18. It keeps him out of booking slots and auto-dispatch.
- **Work days:** Mon–Thu on his row. Leave Adam's blank, which means any day.
- **Capabilities** (Team tab): leave General pest, Mosquito, Lawn / tree & shrub, Rodent and Termite / WDO on. Mark a line *Qualified* once Adam has seen him do it.
- **Turn rodent exclusion Off by hand.** The title on his draft offer, "Field Service Technician (Technician I)", starts every line on, and *Needs review* does not block an assignment. The 2026-12-04 ruling names pest, lawn and tree & shrub. It does not name rodent sealing, the first rodent visit or Arborjet palm injection, so those stay with Adam until he says otherwise. Arborjet has no switch of its own (it sits in the lawn line), so check those visits by hand.
- **WDO inspections** need the license category first.
- **Clock in and out by hand** in the app during the ride-along. Truck clock-in cannot start a trainee's shift, and Adam's truck device must not be linked to him.
- `GATE_COMMISSION_SOLD_BY=true` records who sold each estimate. A seller cannot be added after the customer accepts. It pays nothing by itself.
- `GATE_TECH_SHIFT_HOURS=true`, then fill in his shift hours. It keeps bookings inside them and lets the app remind him to clock in.

## By Jan 13 (First Pay Run)
Set employment type W-2 and his pay rate on the Team row. In Payroll, set his overtime coverage (with production share on, a blank one blocks a check that has a share or overtime) and record his W-4 (none on file is withheld as single). Approve his Jan 4–10 timesheet: a pay run cannot be finalized while his hours are unapproved. For Mercury pay, set his recipient and the API key. Check the pay lines on a draft pay run first.
- `GATE_PAYROLL_PRODUCTION_SHARE=true` (hourly vs production-share weekly pay calculation).
- `GATE_PAYROLL_COMMISSION_LEDGER=true` (new-sale commission tracking on collected recurring accounts).
- `GATE_PAYROLL_MERCURY_STATUS=true` and `GATE_PAYROLL_MERCURY_PAY=true` (after `MERCURY_API_KEY` is set and tested).
- `GATE_PAYROLL_REVIEW_BONUS_IMPORT=true`.
- `GATE_PAYROLL_FAMILY_EMPLOYEE=true` (only if applicable for January payroll).

## Jan 18 (First Solo Day)
Set his "Ramp extra minutes" on the Team row (added to each stop while he is new). Then set these in one Railway update, and tick "Can be assigned field work" on his Team row:
- `GATE_MULTI_TECH_CONFIRM=true` gives each technician his own hours. While it is off, one technician's visit blocks the other's same hour, and office "Auto" can save a visit with no technician.
- `GATE_ESTIMATE_SLOT_ONE_PER_HOUR=true` shows each estimate time once instead of once per technician.
- `GATE_MULTI_TECH_TEXT_TIMES=true` makes times offered by text follow each technician's route.
- `GATE_TECH_OUT_AUTO_MOVE=true` lets the office move confirmed stops to the other technician when one is out.

**Moving existing visits to him.** `GATE_AUTO_DISPATCH_KEEP_TECH` keeps every assigned visit on its technician, so nothing above gives him one. `ops/agents/second-tech-handover.js` still follows the old split. Before using it:
- It refuses lawn, tree & shrub and exclusion. Adding the lawn line also adds Arborjet, which must stay out.
- It moves whole service lines and has no stop-count balance. A dry run on 2026-12-22 for Jan 18 listed 717 visits in 196 series: every movable Mon–Thu pest, mosquito, rodent and termite customer. Its `--zips` option also assigns territory ZIPs, which switches on the night-run rule above.
- It leaves one-time visits, grouped visits, and customers with a visit on his days off.
- It refuses to write until he is bookable. If he is made bookable before Jan 18, mark him out for the remaining ride-along days first.

## Hold Until the Owner Approves
- `GATE_DYNAMIC_SALES_LADDER` (5–15% sales commission ladder, owner flip only): decide before Jan 1. While it is off, a checked sale accepted on or after Jan 1, 2027 locks a flat 5%, and existing sales never reprice. Flip it only after the shadow checks pass, the annual prepayment split is reconciled, and the written start date and notice reference are saved in `tech_rewards.sales_pilot` (see "Commission pilot" in `docs/gates-and-env.md`).
- `GATE_TECH_ESTIMATES`: off until paid property-lookup spend is explicitly approved for Tech #2 field quoting.
- `GATE_TECH_BILLING`: off until the owner turns it on and ticks "Can handle billing".
- `GATE_TECH_TRUCK_PHOTO_CHECK`: paid AI vision spend.
- **Keep off (retired under Offer Letter v11/v12):** `GATE_TECH_REWARDS_MONTHLY_BONUS` and `GATE_TECH_REWARDS_STAY_BONUS`.
