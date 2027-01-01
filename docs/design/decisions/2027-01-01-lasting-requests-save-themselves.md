# A customer's lasting request saves itself

Owner, 2027-01-01: "Yes. And calls too, right?" to the plan: save lasting requests from texts and emails by themselves, as calls already do; if it is unclear whether one lasts, save it too; "just this time" is not saved; an alert stays until the note is saved or somebody taps One visit only.

**What set it off.** A customer texted during a visit not to spray two areas. The reader was not sure it was lasting and rang an alert. The alert closed itself 21 minutes later because somebody had answered and the visit was done. Nothing was saved.

**Now**

- Special instructions, access, pet and parking notes from a text or an email go on the profile as a dated line in the customer's own words. They are added under what is there, never over it. The customer sees them in the portal.
- It saves only when the sender is surely the customer (main phone, or an email address on one customer) and the customer has one home. Anything else rings the alert.
- One-visit words ("today", "this time", a date) are never saved by themselves.
- "No dogs" and "not sure" pet reports, and irrigation notes, still wait for a person.
- The alert no longer closes on an answer and a finished visit. This replaces option B of 2026-11-02. An access note of unclear length now saves (it was dropped in silence since 2026-10-21); one with one-visit words still stays silent.

**Off switches:** `GATE_SMS_OPERATIONAL_ACTIONS` and `GATE_EMAIL_OPERATIONAL_ACTIONS`, as before.

Code: `server/services/message-note-save.js`. Rules: `docs/admin-notifications.md`.
