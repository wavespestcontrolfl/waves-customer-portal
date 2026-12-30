# 2026-12-30: The customer page shows the home's public record

**Decision** The customer's Property tab has a Public record list under Property Details: home size and floors, feet around the home, lot, paved area, units, year built, walls, foundation, roof, pool, pool permit, water within 50 ft and flood zone. It shows only what is known. A normal answer is left out: one unit, no pool, no flood risk. A lot size or pool the office already has on file is not repeated. Two or more homes each show their own.

**Context** Owner, 2026-12-30: "show me the facts on the customer page next".

**Reasoning** The hourly pass already saves these ([why](2026-12-30-every-home-gets-its-free-county-facts.md)). The title says where they come from, so a county number is not taken for one we measured. Technicians see the main home's facts; the other addresses on an account stay office only. "Property Sqft" is now "Lawn size", because that saved number is the lawn, not the home.

**Switch** The same one, `GATE_COUNTY_HOME_FACTS`.

**Revisit if** he wants to correct a fact here, or quotes should start from them.
