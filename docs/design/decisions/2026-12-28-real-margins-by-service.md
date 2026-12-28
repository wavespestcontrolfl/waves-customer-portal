# 2026-12-28: Pricing > Margins shows what every service really makes

**Decision:** Pricing > Margins opens with the real margin of every service, read from finished visits when the screen opens. Each has two figures: Yours (the technician and vehicle cost cards) and Buyer (a hired technician at the pricing labor rate, van included). The sample-home calculator stays below it.

**Context:** The owner asked for the real and actual cost of every service in one place, with what each number is made of, current product prices, office costs and the usual charts (2026-12-28). His request comes ahead of the 2026-12-06 pause on new features.

**Reasoning:**
- Both figures start from the same minutes. Visits before the first cost card were stored at the loaded labor rate, so their labor is turned back into minutes and priced again. The two are never mixed in one number.
- What a visit billed and used is read as job costing stored it (`server/services/real-margins.js`). Every service adds up to the job costs, and the screen says so in red if it does not.
- Office bills are their own line for one closed month, never inside a service. Free return visits and free assessments are their own numbers. A follow-up sold with a job stays with that job.
- A row says when it has under 10 visits, visits with no products, or visits with no time. One with under 10 visits, or with a third or more listing no products, comes after the others and is not in the chart: missing costs must not name a winner. Red is kept for a third or more.
- A product line says how many of its uses had no price that day.

**Revisit if:** a hired technician has a cost card of their own; that card should then set the Buyer rate.
