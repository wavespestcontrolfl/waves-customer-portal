# 2026-12-24 — One alert per problem

**Decision:** Ad spend problems share one alert a month. A texting outage is one alert with a count. A technician gets one evening card that covers open visits and clocking out.

**Context:** One bad evening could send a technician two cards. One texting outage could ring once per customer, and one overspending campaign could open three alerts.

**Reasoning:** Each of these is one thing to fix. The evening card reuses the visit rows and the Clock out button the cards already had. Failures about a single phone number stay separate, because each one needs its own fix.

**Revisit if:** an outage alert hides a customer who needed a call.
