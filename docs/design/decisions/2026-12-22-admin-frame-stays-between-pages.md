# 2026-12-22 — The admin frame stays in place between pages

**Decision:** Moving between admin pages changes only the page area. The menu, phone bars and bell stay mounted, and the login check runs behind the open page instead of in front of it.

**Context:** Every move rebuilt the whole frame and held the next page on "Verifying staff access" until the server answered. It also dropped an unsent Ask Waves question. The owner asked for seamless transitions.

**Reasoning:** The server checks every API request, so waiting on a second check before showing a page added delay, not protection. A switched-off login is still signed out at its next page. Pages keep mounting fresh, so their own loading rules did not change. Ask Waves carries unsent text only: photos could go out about the wrong customer, and a sent question could run twice.

**Revisit if:** pages need to keep their own state between visits, or a page's data can show without an API request.
