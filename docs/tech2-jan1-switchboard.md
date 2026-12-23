# Tech #2 Jan 1 Staged Switchboard

Roll out Tech #2 switches in three stages instead of flipping everything on one morning. Do **Stage A** immediately so shadow mode collects three full weeks of real routing data before Jan 1.

## Stage A — This Week (Prerequisite, `$0/mo`)
1. **Fill the Team tab Service-Line Map** (`/admin/team` -> Service Line Map).
   - Assign Pest / Mosquito / Termite / WDO to Tech #2's lane (`pest`) and Lawn / Tree & Shrub / Exclusion / Palm to the owner / lawn technician (`lawn`), keeping the owner / lawn technician open for overflow pest in their route ZIPs on appointment days.
   - Until this map is filled, `GATE_SERVICE_LINE_MAP=shadow` logs `no_map` across active routes and produces zero routing proof.
2. **Observe 3 weeks of shadow logs (Dec 2–Dec 23):**
   - `GATE_SERVICE_LINE_MAP=shadow`
   - `GATE_AUTO_DISPATCH_FULL_DAY_REPACK=shadow`
   - `GATE_SHARED_ARRIVAL_WINDOWS=shadow`

## Before the First Sign-In (Access Limits, `$0/mo`)
Set these before Tech #2 gets a working login, even if that is before Jan 1. Both are off unless set to exactly `true`, and both change only in Railway (Settings -> Advanced -> Features shows them but cannot flip them). Follow the blackout windows in Stage B.
1. **Create the login with the `technician` role.** An `admin` login skips every limit below.
2. **Review [the technician route list](technician-reachable-routes.md), then set `GATE_STAFF_DEFAULT_DENY=true`.** A technician login then reaches only the approved list and gets a 403 on every other staff route. While it is off, the list only logs what it would have refused.
3. **Set `GATE_TECH_LOGIN_PRIVACY=true`.** Customer alerts and promises then reach a technician only for customers on their own route. While it is off, they can include other customers.
4. **Check it:** sign in as the technician (or use Field view on an admin phone) and confirm Schedule, Messages, Customers, Inventory and Today load.

## Stage B — Jan 1 (Tech #2 Start Day, `$0/mo`)
Flip routing, capacity, and multi-tech conflict switches together in one Railway update outside production blackout windows (`3:50–4:20 AM ET`, `8:40–9:40 AM ET`, Mon `6:40–7:15 AM ET`):
- `GATE_SERVICE_LINE_MAP=live` (routes Pest/Termite/Mosquito to Tech #2 Mon–Thu first; keeps Lawn/T&S/Exclusion/1st Rodent/Palm with the owner / lawn technician).
- `GATE_MULTI_TECH_CONFIRM=true` (allows two techs to hold overlapping hours cleanly).
- `GATE_MULTI_TECH_TEXT_TIMES=true` (route-aware open booking slots per tech).
- `GATE_ESTIMATE_SLOT_ONE_PER_HOUR=true` (shows one clean slot per hour instead of duplicate slots per tech).
- `GATE_TECH_OUT_AUTO_MOVE=true` and `GATE_TECH_OUT_REDISTRIBUTE=true` (`autoMoveEnabled` requires both switches to redistribute confirmed stops to the other tech if a tech is out, honoring service split).
- `GATE_TECH_SHIFT_HOURS=true` (enforces each tech's shift start/end once final schedule checks are verified).
- **Hold until needed / approved:**
  - Keep `GATE_SHARED_ARRIVAL_WINDOWS=shadow` until weekly pest demand exceeds target solo-tech route fill (`38+ stops/wk`).
  - `GATE_DYNAMIC_SALES_LADDER` (5–15% sales commission ladder, owner flip only): decide before Jan 1. While it is off, a checked sale accepted on or after Jan 1, 2027 locks a flat 5%, and existing sales never reprice. Flip it only after the shadow checks pass, the annual prepayment split is reconciled, and the written start date and notice reference are saved in `tech_rewards.sales_pilot` (see "Commission pilot" in `docs/gates-and-env.md`).
  - Keep `GATE_TECH_ESTIMATES` off until paid property-lookup spend is explicitly approved for Tech #2 field quoting.

## Stage C — Before Jan 15 (First Payday)
Verify payroll core prerequisites first (`GATE_PAYROLL=true` and `GATE_PAYROLL_PAY_LINES=true` must be enabled so weekly commission and bonus lines attach to paychecks), verify Tech #2's Team row and Mercury API key, and verify expected pay lines on a draft pay run before finalizing the first paycheck:
- `GATE_PAYROLL=true` and `GATE_PAYROLL_PAY_LINES=true` (payroll calculation and pay-line generation prerequisites).
- `GATE_PAYROLL_PRODUCTION_SHARE=true` (hourly vs production-share weekly pay calculation).
- `GATE_COMMISSION_SOLD_BY=true` and `GATE_PAYROLL_COMMISSION_LEDGER=true` (new-sale commission tracking on collected recurring accounts).
- `GATE_PAYROLL_MERCURY_STATUS=true` and `GATE_PAYROLL_MERCURY_PAY=true` (after `MERCURY_API_KEY` is set and tested).
- `GATE_TECH_REWARDS_SCOREBOARD=true` and `GATE_PAYROLL_REVIEW_BONUS_IMPORT=true`.
- `GATE_PAYROLL_FAMILY_EMPLOYEE=true` (only if applicable for January payroll).
- **Hold until pre-launch test approval:** `GATE_TECH_TRUCK_PHOTO_CHECK` (paid AI vision spend).
- **Keep off (retired under Offer Letter v11/v12):** `GATE_TECH_REWARDS_MONTHLY_BONUS` and `GATE_TECH_REWARDS_STAY_BONUS`.
