# 2026-12-30: The Local Services agent points the ad at the gaps

**Decision:** An agent in the portal changes the ZIP codes and services of the Google Local Services ad to fill the open places on the route. The second technician's open places come first.

**Owner:** "The agent should have authority to change zip codes based on gaps we're trying to fill, and should be maybe even doing changing the services and the campaigns based on gaps we're trying to fill." Earlier the same day: filling his routes first is "the priority after the 2-week training period", or "maybe even during the training period".

- It looks once a day and changes the ad at most once a week. Google needs hours to show a change, and most callers book days ahead.
- It starts on January 11, after the approved $300 test, so the test measures one setting.
- It picks whole areas near work already on the route, at least three, so a small area does not dry up the calls.
- It only turns services off and on that the owner turned on at Google. When many places are open, every service stays on.
- A change made by hand at Google wins for 14 days.
- It never changes the budget, bids, hours or whether the ad runs. Those stay the owner's.
- Its switch is `GATE_LSA_GAP_FILL`. `restore` puts the owner's own settings back.

**Replaces:** "The portal only reads them" for Local Services in [the PPC campaign buttons decision](2026-12-29-ppc-campaign-buttons.md), for places and services only.
