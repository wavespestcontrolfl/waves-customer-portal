# Tech #2 Staged Switchboard

What to turn on for Tech #2, and when. Rewritten 2026-12-22. The first version followed a pest-only split that the owner replaced on 2026-12-04: Tech #2 covers "everything". Owner 2026-12-22: rodent sealing included; he takes all visits and Adam takes the overflow. Dates moved on 2026-12-28: the owner set the first day to January 18 on 2026-12-26 ("Matt starts January 18th."); the other dates follow from it.

| Date | What happens |
|---|---|
| Mon Jan 18, 2027 | First day. Two ride-along weeks with Adam (Jan 18–29). No route of his own. |
| Wed Jan 27, 5 PM ET | Last moment to approve the first pay run |
| Fri Jan 29 | First payday |
| Mon Feb 1, 2027 | First solo route, Mon–Thu |

Switch states below were read in production on 2026-12-22. Read them again before acting: Settings -> Advanced -> Features. Change them in Railway outside the restart blackout windows (`3:50–4:45 AM ET`, Mon `6:40–7:15 AM ET`). Every step is `$0/mo` except the paid items named in the hold list.

## Not before Feb 1: `GATE_SERVICE_LINE_MAP`
This switch is how "he takes all visits, Adam takes the overflow" works for new bookings: each service goes to its home technician, and the gap technician gets what he cannot take. It was removed from production on 2026-12-14, and the live map (`service_line_techs`) still names Adam as home on all six lines with no gap technician. Turned on like that, `live` would drop every Tech #2 opening. Fill the map first (Feb 1 steps below).

`GATE_TERRITORY_ROUTING` reads `true` but acts only through this map, and only for a ZIP that has a technician. `GATE_TERRITORY_NIGHT_RUN` also reads `true` and does **not** need the map: once a ZIP in `territory_zips` has a technician, the night run keeps unassigned pest, mosquito, rodent and termite visits there for him alone. No ZIP has one today. Leave them that way.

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

## Jan 18 (First Day, Ride-Along)
- **Leave "Can be assigned field work" off** on his Team row until Feb 1. It keeps him out of booking slots and auto-dispatch.
- **Work days:** Mon–Thu on his row. Leave Adam's blank, which means any day.
- **Capabilities** (Team tab): leave all six lines on, rodent exclusion included (owner 2026-12-22). Mark a line *Qualified* once Adam has seen him do it.
- **Skills are set by job** (owner 2026-12-26): Staff, open his row, Skills. Six tabs, a setting per job, and an "All" line that sets the whole tab. Off for one job keeps that work with Adam, in booking, auto-dispatch, rain moves and the handover, and leaves the rest of the tab alone.
- **WDO and Arborjet are Cleared** for every technician (owner 2026-12-26), so from his first solo day booking and auto-dispatch can give him both. To keep either with Adam, set it to Off for him: Staff, open his row, Skills. The office can still assign one by hand and sees a warning.
- **Clock in and out by hand** in the app during the ride-along. Truck clock-in cannot start a trainee's shift, and Adam's truck device must not be linked to him.
- `GATE_COMMISSION_SOLD_BY=true` records who sold each estimate. A seller cannot be added after the customer accepts. It pays nothing by itself.
- `GATE_TECH_SHIFT_HOURS=true`, then fill in his shift hours. It keeps bookings inside them and lets the app remind him to clock in.

## By Jan 27 (First Pay Run)
Set employment type W-2 and his pay rate on the Team row. In Payroll, set his overtime coverage (with production share on, a blank one blocks a check that has a share or overtime) and record his W-4 (none on file is withheld as single). Approve his Jan 18–24 timesheet: a pay run cannot be finalized while his hours are unapproved. For Mercury pay, set his recipient and the API key. Check the pay lines on a draft pay run first.
- `GATE_PAYROLL_PRODUCTION_SHARE=true` (hourly vs production-share weekly pay calculation).
- `GATE_PAYROLL_COMMISSION_LEDGER=true` (new-sale commission tracking on collected recurring accounts).
- `GATE_PAYROLL_MERCURY_STATUS=true` and `GATE_PAYROLL_MERCURY_PAY=true` (after `MERCURY_API_KEY` is set and tested).
- `GATE_PAYROLL_REVIEW_BONUS_IMPORT=true`.
- `GATE_PAYROLL_FAMILY_EMPLOYEE=true` (only if applicable for January payroll).

## Feb 1 (First Solo Day)
Set his "Ramp extra minutes" on the Team row (added to each stop while he is new). Then set these in one Railway update, and tick "Can be assigned field work" on his Team row:
- `GATE_MULTI_TECH_CONFIRM=true` gives each technician his own hours. While it is off, one technician's visit blocks the other's same hour, and office "Auto" can save a visit with no technician.
- `GATE_ESTIMATE_SLOT_ONE_PER_HOUR=true` shows each estimate time once instead of once per technician.
- `GATE_MULTI_TECH_TEXT_TIMES=true` makes times offered by text follow each technician's route.
- `GATE_SERVICE_LINE_MAP=shadow` shows the Service lines card on the Team tab. On all six lines set Home = Tech #2 and Gap = Adam, check the saved card, then change it to `live`. Until it is live, a new booking goes to whichever technician fits the drive best, not to Tech #2 first.
- `GATE_TECH_OUT_AUTO_MOVE=true` lets the office move confirmed stops to the other technician when one is out.

**Moving existing visits to him.** `GATE_AUTO_DISPATCH_KEEP_TECH` keeps every assigned visit on its technician, so nothing above gives him one. `ops/agents/second-tech-handover.js` does it, and only plans unless told to write. Before using it:
- It moves every service line, one-time visits included (owner 2026-12-22).
- WDO inspections and Arborjet injections move too, because he is Cleared for both. If either is set to Off in his Skills, that work stays with Adam.
- It stops at 12 stops a day. A customer who does not fit stays with Adam that day only, and the dry run lists those days.
- A production dry run on 2026-12-22, for the old solo date of Jan 18, moved 877 of the 1,007 open Mon–Thu visits. Run it again before writing: the numbers change daily.
- Grouped visits stay with Adam. So does a customer with a pest, mosquito, rodent or termite visit on his days off in the first 13 weeks; a lawn or exclusion series like that stays by itself.
- `--zips` also assigns territory ZIPs, which switches on the night-run rule above.
- It refuses to write until he is bookable. If he is made bookable before Feb 1, mark him out for the remaining ride-along days first.

## Hold Until the Owner Approves
- `GATE_DYNAMIC_SALES_LADDER` (5–15% sales commission ladder, owner flip only): the owner chose the ladder over a flat 5% on 2026-12-23. Not flipped yet. While it is off, a checked sale accepted on or after Jan 1, 2027 locks a flat 5%, and existing sales never reprice. Check sales on Staff > Pay > Rewards. Do not check a technician's third recurring sale while it is off. Flip it only after the shadow checks pass, and the start date (January 11, 2027) and the letter are saved in the Sales ladder card on Staff > Pay > Rewards. The owner confirmed the yearly prepaid split on 2026-12-24 (see "Commission pilot" in `docs/gates-and-env.md`).
- `GATE_TECH_ESTIMATES`: off until paid property-lookup spend is explicitly approved for Tech #2 field quoting.
- `GATE_TECH_PRICE_CHANGES`: off until the owner turns it on. A technician then changes a visit's price, or adds an item or discount at checkout, with a reason, and the admins are told each time.
- `GATE_TECH_BILLING`: off until the owner turns it on and ticks "Can handle billing".
- `GATE_TECH_TRUCK_PHOTO_CHECK`: paid AI vision spend.
- **Keep off (retired under Offer Letter v11/v12):** `GATE_TECH_REWARDS_MONTHLY_BONUS` and `GATE_TECH_REWARDS_STAY_BONUS`.
