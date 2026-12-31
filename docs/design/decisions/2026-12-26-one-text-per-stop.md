# 2026-12-26 — Services finished at one stop send one text, and their reports link to each other

**Decision:** When a customer has two or more services at one address on one day with one technician, only the first one finished sends the finished-visit text. Every report of the stop has an "Also at this visit" card that lists the others, each with a link to its own report, or "In progress" while it is still to be finished that day. The owner asked for every double and every triple and approved the list of services.

**Included, in any mix:** pest, lawn, tree and shrub, mosquito, termite stations, termite treatments, rodent stations, rodent trapping (with trap checks and sanitation), rodent exclusion, and other pests (bed bugs, fleas, ticks, fire ants, bees and wasps, mud daubers).

**Left out, each keeps its own text:** WDO inspections and pretreatments, other inspections and assessments, re-services, honey bees, wildlife, dead animal removal, soil tests, and billing-only items.

**Rules:** They stay separate visits with their own sheet, record, report, report email, price and invoice. The text goes on the first service, not the last, so an unfinished sheet never leaves the customer with nothing (replaced on 2026-12-30: [the finish text waits for the last job](2026-12-30-finish-text-waits-for-the-last-job.md), once `GATE_HOLD_STOP_TEXT` is on). A bill whose pay link rides the text still sends its own. A visit that was not performed also sends its own. Any doubt sends the text.

**Undo:** `GATE_ONE_TEXT_PER_STOP` off. Reports already linked stay linked.
