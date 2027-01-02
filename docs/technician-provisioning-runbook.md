# Technician Provisioning Runbook

How to create, hand off, and (if needed) deactivate a field-technician
account.

**Two creation paths exist — order matters.** The Time Tracking Team tab's
"+ Add Technician" creates a *profile only* (name/phone/email/payroll — no
password, no login). Credential provisioning is the register API call
below. **Register FIRST** for a login-capable hire: register creates the
full account, and the Team tab then shows it for payroll fields. If a
profile row was already created for the hire's email, register returns 409
— don't fight it: have the hire use "Forgot password" on the login page
with that email instead (it sets their first password via the emailed reset
link), and add licensing via the compliance surface.

## Placeholders before a hire (Tech #1, #2, #3)

A hire who has not started is a **prospective** row: Team tab → "+ Add
Technician" → Employment = *Prospective*. Only a name is needed. A
prospective row cannot sign in, is never offered as a booking slot, never
holds dispatch capacity, never appears on a customer surface, and is not a
drop target on the board. Every visit writer checks this at save time
(`server/services/technician-eligibility.js`), so a stale schedule screen
cannot put a customer on it either.

When the person starts (order matters — the register API below is for a
brand-new row and returns 409 once the placeholder owns the email, and
"Forgot password" refuses a row that is not active):

1. Rename the placeholder to the hire's name (allowed only while the row has
   no visit, time, or payout history — a row that already worked is a
   person, never recycled; a replacement hire gets a new row).
2. Team tab → Edit: set the hire's real mailbox as the email and Employment
   = *Active*. Save. (An active row requires an email.)
3. Have the hire use **"Forgot password"** on `/admin/login` with that
   email — the emailed reset link sets their first password. Do NOT call the
   register API for a placeholder.
4. Add licensing on the Compliance page, then tick **"Can be assigned field
   work"** on the Team tab once they may take solo stops. Employment and
   field eligibility are separate on purpose: an office admin stays active
   without ever becoming dispatchable, and a trainee can sign in before they
   take work.
   Also enter **Legal name** on the Team tab's Edit form: it prints on the
   state forms in place of the display name. **Compliance → Licenses → ID
   application** downloads FDACS-13606 (Rev. 03/26) filled from the staff
   record. The applicant completes the dates, statements and background
   questions; the licensee or certified operator signs only after 5 days of
   field training are done, because the signature certifies them. Online
   filing (aeslicensing.fdacs.gov) does not need the paper form.
5. Staff → their row → **Skills**: a setting per job, in six tabs, with an "All" line
   that sets the whole tab. A hire starts with every job of all six
   (general pest, mosquito, lawn/tree & shrub, rodent trapping and
   bait, rodent exclusion, termite) at *Needs review*, except that a job
   title with "Pest" and no lawn or tree word starts lawn and exclusion at
   *Off*. At *Needs review* auto-dispatch may still place them there
   but scores those stops lower. Mark a job *Qualified* once you have
   seen them do it; *Off* stops auto-dispatch from offering them that work
   (visits already assigned are listed for manual reassignment, never
   moved). The editor records who verified each category and when.
   **WDO inspection** and **Arborjet injection** are two clearances below them,
   *Cleared* for every hire (owner 2026-12-26). Set one to *Off* for a person who should
   not do that work: booking and auto-dispatch then give it to someone else, and the
   office sees a warning when it assigns one by hand.

### Hired button (Google sign-in)

One step replaces steps 1 to 3 above for a hire who signs in with Google
(owner 2026-11-22). Make the hire's company Google account, link its address on
the row (Team tab, Google sign-in), then press **Hired** on the prospective row.
Fill in the hire's email and first day (name, phone, pay rate, job title and
employment type are prefilled from the row). The form names the address, and
the button reads **Hire with Google sign-in**. The row becomes an active account
that signs in with that Google address and nothing else: no password, no link,
no email. Hand the hire the Google account in person. The row then shows
"Signs in with Google", and "Forgot password?" sends that hire nothing. This is
the way to turn on the login of a job offer hire, because the email on a job
application is one nobody proved. The hire is not field-dispatchable until you
tick that box (step 4), and the Onboarding card lists their required documents
once they sign in. The button shows while staff Google sign-in is on. The manual
steps above still work.

The Google press is for a technician row that never held a sign-in (no
password, no earlier sign-in, no two-step enrollment), never an office (admin)
row. For a person who had an account before, turn the account on again from
the edit form.

## Before you start

- You need an **admin session token** (log into the admin portal, or use the
  login endpoint). Registration is `requireAdmin`.
- Pick a **temporary password** that satisfies the staff policy: at least 12
  characters with three of {lowercase, uppercase, number, symbol}. It only
  needs to survive one login — the account is created with
  `must_change_password` armed, so the hire is forced to set their own
  password before anything else works.
- Have the hire's **FDACS applicator license number and expiry** if they are
  already licensed. Passing them at registration is what arms the daily
  license-expiry watch (it reads `technicians.license_expiry`); nothing else
  in the product backfills these fields. If the hire is not yet licensed,
  omit them and add them once the ID card is issued.

## Create the account

```bash
curl -sS -X POST https://portal.wavespestcontrol.com/api/admin/auth/register \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "First Last",
    "email": "tech@wavespestcontrol.com",
    "password": "<temporary password>",
    "role": "technician",
    "fl_applicator_license": "JF000000",
    "license_expiry": "2027-06-30"
  }'
```

- `role` accepts only `technician` or `admin` (defaults to `technician`).
- `fl_applicator_license` (≤50 chars) and `license_expiry` (`YYYY-MM-DD`)
  are optional; malformed values are a 400 and nothing is created.
- 409 means the email is already in use (canonical, case-insensitive match).
- The 201 response echoes `mustChangePassword: true` — confirm it before
  handing off.

## Hand off

**The registered email must be a real mailbox the hire can open at
handoff** — the forced password change on the admin login surface is
completed through an emailed reset link.

1. Give the hire the email + temporary password **out-of-band** (in person
   or by voice — not SMS/email that persists next to the address).
2. First login forces them to set their own password before anything else
   works (the middleware 403s every API call until they do). Both entry
   points lead to the same flow: `/admin` (and `/tech`, which now
   redirects there) bounces unauthenticated visitors to the shared
   `/admin/login`, and logging in there with the temporary
   password discards the session and routes to the reset screen, which
   emails a reset link to their registered address. They set their own
   password from that link and log in again. This is the deliberate
   forced-reset flow — do not hand-edit it.
3. Install the **Waves Admin** iPhone app on their company/work iPhone
   (see **Phone app setup** below) and have them sign in. It opens on Schedule.
   Push notifications and location are enabled during first launch.

### Phone app setup (Day-1 onboarding)

Phone installation is a Day-1 onboarding step handled here — Waves Admin
does not show an in-app Safari "Add to Home Screen" banner (owner
2026-12-19), so new hires are not steered into a browser shortcut instead
of the native app.

1. **Primary (company/work iPhone — required for Tap to Pay, alerts, and
   GPS):** Install the native **Waves Admin** iOS app (`ios/WavesPay/README.md`):
   - Register the iPhone UDID under Apple Developer team `BMNXJ4Q89M` (or
     invite the hire through TestFlight once distribution is live).
   - Install **Waves Admin** onto the iPhone (Xcode or TestFlight), open it,
     and allow **Location** and **Notifications** on first launch.
   - Sign in with their company Google account (or email + password + two-step
     code); technicians land directly on Schedule.
2. **Temporary Safari fallback (only before the native app is installed):**
   - Open `https://portal.wavespestcontrol.com/admin` in iOS Safari.
   - Tap the **Share** button (square with up arrow), choose **Add to Home
     Screen**, and open the saved icon to sign in once.
   - Switch to the native **Waves Admin** iPhone app before solo routes so
     Tap to Pay on iPhone and native push/location alerts work.

### Truck & tool-kit assignment (Day-1 onboarding)

Assign the hire's truck and equipment kit before their first shift so
**Schedule → Truck → Check** loads their vehicle instead of saying that no
truck is assigned to them:

1. Open **Equipment → Assets** in Waves Admin and assign the technician to
   their vehicle.
2. Add or verify every tool, sprayer, spreader, and safety item riding on that
   truck under **Equipment → Assets** so it appears on the technician's
   pre-shift/weekly truck check.

### Lawn assessment photo framing (Day-1 training)

Cover these three framing rules during Day-1 field training (also available
under **Photo tips** on the capture screen without blocking assessments):

- Stand upright, angle the phone at roughly 45°, and capture a 6–8 ft section
  of turf.
- Keep shadows and feet out of frame.
- Take 1–3 photos per visit: front yard, side yard, and any trouble spots.

## Tech line (their own Twilio number)

Each field technician can hold one Waves Twilio line — the number on the
customer's digital card and the one customers text and call to reach *that*
tech. Dark until `GATE_TECH_LINES=true` (Railway; read live, no redeploy);
while dark the line behaves like an unassigned office number, so nothing sent
to it is lost.

1. **The number itself** is already ours and already wired — Twilio holds it
   with the same webhooks as the location lines (`/api/webhooks/twilio/voice`,
   `/sms`, `/call-status`), on the customer profile / trust products, and in
   the A2P messaging service. Buying another line later: repeat that Twilio
   setup, then add the number to `fieldTech` in
   `server/config/twilio-numbers.js` **and** `client/src/constants/techLines.js`
   (one PR — the registry is the authority; the client list feeds the pickers).
2. **Assign it on the Team tab** (Add / Edit Technician → *Tech line*). One
   holder per line — the API answers `409 TECH_LINE_TAKEN` if another tech
   already has it. The tech must be *Active* and *Can be assigned field work*
   for the line to reach them; otherwise it stays an office line.
3. **What then happens** (gate on): a text to the line rings the office bell
   and sits in `/admin/communications` as today AND shows on the tech's home
   screen as a kept card ("Text on your line") with a push; a call rings the
   tech's cell for 15 s with the press-1 screen, then the office forward list,
   then voicemail. On a day the tech does not work (Work days below, or marked
   out) the cell and the push stay quiet and the office list rings straight
   away; the text card waits. The customer card / Save-contact vCard carries the line.
4. **Who-answered attribution**: add the tech's cell to
   `WAVES_CSR_NUMBER_MAP` (`+1…:Name`) so a call they accept is scored under
   their name instead of *Unknown*.
5. **Offboarding**: clear the line on the Team tab (or the deactivation leaves
   it assigned but inert — an inactive holder never rings). Reassign it to
   the next hire from the same picker.

6. **From Schedule**: once the line is assigned, the stop's
   *Call* rings the tech's own phone first (press 1) and then the customer
   with the line as caller ID; *Text* opens a compose that sends from the
   line. Both reach only the customer of a visit on the tech's route, and
   every send passes the customer-messaging guards (consent, suppression,
   landline check). Like the office composer's manual texts, a tech's text
   is a human tap (`tech_line_text` is an operator entry point) and is NOT
   held by the automated-message quiet-hours window — the tech decides
   when to text. *Call* needs the tech's cell on their staff row
   (`Phone`) — an office line there is refused.

Not yet: automated visit texts from the line (owner ruling — those stay on
the location lines).

## Work days (`GATE_TECH_WORK_DAYS`)

Set a technician's weekdays on the Team tab: Edit, then "Work days" (seven
toggles; all seven on means every day, and at least one must stay on). With
the gate on, the portal stops offering or automatically placing that
technician's work on a day they do not work: slot offers skip them, and an
automatic booking that lands on such a day stays unassigned for the owner,
exactly like an absence. The office can still put them on an off day by hand;
the schedule save, board drag and assign go through and show a warning line
("<Name> does not work on Fridays."). The open-visit nudge still reaches a
tech who really holds a visit on an off day. Gate off: the setting is ignored.

## Service lines (`GATE_SERVICE_LINE_MAP`, off until Feb 1)

Removed from production on 2026-12-14. For Tech #2 the plan is Home = Tech #2 and Gap = Adam on every line (owner
2026-12-22: he takes all visits, Adam takes the overflow); the steps are in `docs/tech2-jan1-switchboard.md`. Do not
set it to `live` while the card names only one technician: new bookings would then be offered only that technician.

With the gate on `shadow`, the Team tab shows a "Service lines" card (admin only): a
Home tech and a Gap tech for each of General pest, Mosquito, Lawn / tree & shrub, Rodent
and Termite / WDO. Set it once the hire exists, even as a prospective row (a prospective
home tech reads as "not assignable", so the gap tech shows as the one it would pick).
Shadow only: the map changes no booking and sends nothing. It only logs, after each
booking, the technician actually chosen next to the one the map would pick
(`service_line_pick_shadow`; read it at `/api/admin/timetracking/service-lines/shadow-summary`).
Gate off: the card is hidden and nothing is logged.

## What the account can do

A technician logs in to the admin app and lands on Schedule; `/tech`
is retired and redirects into the admin app. What the role may reach is an allow-list in
`server/middleware/technician-scope.js`: their own schedule and visits,
timesheet and mileage, texts with customers on their own visits, promises,
protocols, the knowledge base, equipment and inventory stock reads, and the
job-card restock request. On the profile of a customer on their route, the Billing
tab shows the balance, prepaid plans, invoices with their lines, payments and the
monthly rate, to read (owner 2026-12-23). With **Can handle billing** ticked on the Team tab
(and `GATE_TECH_BILLING` on) they may also switch a customer on their route to
annual prepay, record a cash or check payment, void an invoice and refund a payment
(customer profile, Billing tab); the admins
get a Billing bell each time. With `GATE_TECH_PRICE_CHANGES` on they may change the
price of an open visit on their own route (Edit on the visit) and add an item or
discount at checkout, with a reason; the admins
get a Billing bell each time. With **Can use office messages** ticked (no gate;
off for everyone until an admin ticks it) they work Messages like the office:
texts with every customer and unknown number, calls, recordings and calling back
from the Waves line, voicemail, the Portal tab, the Queue and every promise.
Texts and portal items about bills and payments show (owner 2026-12-23), except one
with card, account or sign-in details and a text to a third party who pays. Those, job applicants, company email,
templates, call routing, scheduled sends, blocking a number and exports stay
admin-only. Such a technician hears whole recordings, and a call can include
billing talk. Calling back rings their own cell, so the **Phone** on their Team
row must be filled in. A technician sees the prices on their own visits: the visit,
its add-ons and discounts, the plan rate, prepayments and the accepted estimate
(owner 2026-12-23). Vendor prices, job costs, other invoice work, pricing, revenue, marketing, settings and the
estimates pipeline are admin-only. The allow-list is enforced when
`GATE_STAFF_DEFAULT_DENY` is on (a technician gets a 403 off the list); with
it off the same list only drives a "would-deny" log. The full rendered list
is `docs/technician-reachable-routes.md`, regenerated with
`node scripts/staff-route-census.js` (`npm run check:technician-routes`
checks it is current).

Retired 2026-12-31 (#12387, #12428, #12367, #12440, #12602): that all other invoice work and estimates are admin-only. What a technician may now do with
[invoices they send](design/decisions/2026-12-31-technicians-send-invoices.md), [invoices they create](design/decisions/2026-12-31-technicians-create-invoices.md),
[credit and payment plans](design/decisions/2026-12-31-technicians-credit-and-payment-plans.md), [a prepaid year](design/decisions/2026-12-31-technicians-bill-a-prepaid-year.md)
and [estimates](design/decisions/2026-12-30-technicians-act-on-their-estimates.md) is in those pages.

## Deactivate / offboard

Use the existing deactivation endpoint — never a direct DB update, which
would skip credential revocation:

```bash
curl -sS -X DELETE \
  https://portal.wavespestcontrol.com/api/admin/timetracking/technicians/<id> \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

It runs the full offboard atomically: refuses if the tech has an active
timer or is the final admin, sets employment status to `inactive` (and
the legacy `active = false`), bumps
`auth_token_version` (revoking every issued JWT), clears pending
password-reset tokens, deactivates push subscriptions, and disconnects
sockets. The staff row is never deleted — visits, time entries, payroll,
and reports reference the technician id. The response lists the tech's
**future assigned visits**; they are left on the schedule for manual
reassignment, never cancelled or rewritten.

## Related

- Register handler: `server/routes/admin-auth.js` (`_handlers.register`).
- Forced-change enforcement: `server/middleware/admin-auth.js`.
- License-expiry watch: `~/waves-ops/ops-crons/checks/f31-tech-licenses.js`
  (alerts at expired/7/30/60 days for active technicians).
