# 2027-01-02: One report per stop

**Decision:** When a stop has two or more finished services, any of its report links opens one page for the whole stop. It starts with one greeting that names every service and one short paragraph, without titles. Each service's own details follow under its name. A stop of one service prints its text as one paragraph, also without titles. The owner, asked for exactly this: "Okay, go."

This replaces two things on the live page: the four titles of [the written report](../DECISIONS.md) (What we found, What we did and why, What to expect, What's next), and the "Also at this visit" links of [one text per stop](2026-12-26-one-text-per-stop.md) for services that are finished. A service still in progress stays in that list.

**Rules:**
- The paragraph uses only sentences the reports already print. No model writes it. What was found and done goes up; what to expect and when to call stays with its service. No sentence is lost.
- They stay separate visits, each with its own record, link, price and invoice.
- The timeline, season, technician and visit-count cards print once. Re-entry and Poison Control print for every service, because they are safety instructions.
- A visit the customer declined, or an inspection only, keeps its own page: the shared greeting says the services are complete.
- A report kept from the customer never joins. Any doubt leaves a service as a link.

- The PDF has no titles either. The download and the stop's email carry one PDF for the whole stop, and the email has one link. Each service keeps its own re-entry and pet instructions in the email.
- Ask Waves answers a safety, watering or product question for every service of the stop. An answer that is the same for all is given once.

**Look:** no new parts.

**Undo:** `GATE_ONE_REPORT_PER_STOP` off.
