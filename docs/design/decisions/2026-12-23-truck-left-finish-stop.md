# 2026-12-23 — "Finish Dana P.?" when the truck leaves an open stop

**Decision:** When the truck drives away from a visit still marked On site, its technician (the owner included) gets one card and one push, "Finish Dana P.?". **Close out** opens that visit's closeout; **I'm coming back** puts the question away. It asks once per arrival.

**Context:** Owner approved the mockups for less tapping in the field (2026-12-22). Until now the first reminder about an open visit was the 7 PM text.

**Reasoning:**
- It reads the truck positions the Bouncie receiver already handles, so there is no new job, and it asks within about a minute of leaving.
- Left means over 400 m from the pin after being seen within 250 m of it since the arrival. Moving the truck along a long property, or a wrong pin, asks nothing.
- A closeout waiting out its 60-second undo is already done, so it asks nothing.
- The push goes to the owner's phone too, unlike the alerts of 2026-12-21, because the owner runs a route and asked for this one. The customer's name shows only in the technician's own Waves Admin app; any other device says "Finish your last stop?".
- The minutes the truck was there are filled in as the time on site for an admin, who can change or clear them. A technician may not set time on site (existing rule), so theirs is still measured to the moment they finish.
- "I'm coming back" stays longer than one word: Back alone reads as leaving the screen (2026-12-23-one-word-buttons-and-a-thumbs-up-like.md).
- It never closes the visit or the time clock, and nothing goes to the customer.

**Revisit if:** technicians dismiss it often, or trucks regularly park more than 250 m from the pin.
