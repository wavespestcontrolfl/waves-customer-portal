# 2026-12-29: The customer search on a quote shows every match

**Decision:** Finding a customer on Create estimate (Quick and Details) has no limit on matches. The list shows 100 at a time with "Showing 100 of 130" and Load (`MoreMatches`, shared with the Schedule search). When few names match, sound-alike names follow under "Did you mean". On Quick, a row is two lines: name and phone, then the address. New customer sits above the list, with Cancel beside it.

**Context:** Owner, at a customer's home: he typed a first name, the list stopped at 8 people, and nothing said there were more. "Do we have to have a cap?" and "can we make this a little bit more concise with how each box renders? They're quite large."

**Reasoning:** The server already sent up to 100 matches and the screen dropped all but 8. With a long list, New customer under it would be out of reach. A very long name or address is cut with "…" so every row keeps the same height.

**Revisit if:** two people cannot be told apart because the address is cut.
