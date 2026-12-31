# 2026-12-30: The Local Services agent points the ad at the gaps

**Decision:** An agent in the portal changes the ZIP codes and services of the Google Local Services ad to fill the open places on the route. The second technician's open places come first.

**Owner:** "The agent should have authority to change zip codes based on gaps we're trying to fill, and should be maybe even doing changing the services and the campaigns based on gaps we're trying to fill." Earlier the same day: filling his routes first is "the priority after the 2-week training period", or "maybe even during the training period".

- It looks once a day and changes the ad at most once a week. Google needs hours to show a change. It looks 14 days ahead (owner: "I think we should give it 14 days").
- It starts on January 11, after the approved $300 test, so the test measures one setting.
- It picks whole areas near work already on the route, at least three, so a small area does not dry up the calls.
- It only turns services off and on that the owner turned on at Google. When many places are open, every service stays on.
- A change made by hand at Google wins for 14 days.
- It does not change the budget or bids yet. It writes down each day what it would set, so the owner can judge it first. It never changes the hours or whether the ad runs.
- Its switch is `GATE_LSA_GAP_FILL`. `restore` puts the owner's own settings back.

**Budget (owner: "Yes, $1,000 a week max after 20 paid calls"):** what the ad should spend follows the open places in the next 14 days, from February 1 the second technician's.

| Open places | A week | Bidding |
| --- | --- | --- |
| 0 to 4 | $75 | Max per lead |
| 5 to 15 | $150 | Max per lead |
| 16 to 40 | $300 | Max per lead |
| Over 40 | $100 more than now, at most $1,000 | Maximize leads |

A raise needs 20 paid calls, no missed call and a new customer in the last week, and a week since the last raise. The rules are in `server/services/ads/lsa-spend-plan.js`.

**Where to judge it:** Ads, Routes. The panel shows the open places by day, what the agent wants, the days its plan changed, and what the paid leads of each area cost and brought.

**Replaces:** "The portal only reads them" for Local Services in [the PPC campaign buttons decision](2026-12-29-ppc-campaign-buttons.md), for places and services only.
