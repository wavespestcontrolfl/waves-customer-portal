# 2026-12-30: Every home gets its free county facts

**Decision** The hourly map-pin job also reads each active home from free public records, 40 a run, and keeps the answer in `customer_properties.county_facts`: home size, lot, floors, feet around the home, year built, walls, foundation, roof, use, units, paved area, pool, pool permits, flood zone and water within 50 ft. It works from the home's row, so it does not matter how the customer was added. Homes never checked go first, newest first.

**Context** Owner, asking why homes still had no size on file: "Isn't this being automated or automatic when they are added." Of 298 homes sampled on 2026-12-30, 7 had a lot size and none had feet. He said "Yes" to the county sizes, then "I like a lot of these" to the rest.

**Reasoning**
- The facts have their own column. They never replace a size a person entered, and `property_sqft` (lawn area) is not touched.
- A fact is kept only when the parcel's own house number and street match the home's. A unit in a shared building gets no sizes.
- A visit sheet reads them last, after the home, the estimate and the property lookup.
- Quotes do not read them. That needs its own yes.
- Nothing here is paid: no AI and no paid lookup. The paid nightly backfill stays off.

**Switch** `GATE_COUNTY_HOME_FACTS` turns on the pass and the reading together.

**Revisit if** quotes should start from these sizes, or lawn, bed and palm sizes are wanted (county records have none).
