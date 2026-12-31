# 2026-12-26 — Services finished at one stop share one report email

**Decision:** The report emails of a stop go out as one. It waits until every service at the stop is finished, or 60 minutes after the first one, whichever comes first. It lists each service with its own re-entry and pet instructions and a link to its report, and every PDF is attached. The finished-visit text still goes out right away (from 2026-12-30, with `GATE_HOLD_STOP_TEXT` on, it waits for the last job, with no 60 minute limit).

**Why not only the first service's email:** the email is what carries the re-entry and pet instructions, and the text does not. Sending only the first would leave the other services' instructions behind two taps.

**Rules:** The stop and its services are the ones that share a text (2026-12-26, one text per stop). A service finished after the email went out sends its own. Any doubt sends each service its own email, as before.

**Look:** the same parts as the report email: a heading for each service, its re-entry box, its details and a plain link. No new parts.

**Undo:** `GATE_ONE_REPORT_EMAIL_PER_STOP` off. Waiting emails then go out on their own within five minutes.
