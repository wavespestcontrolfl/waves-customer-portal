# 2026-12-30: A stop added from Truck makes nobody later, and a store waits for a day with room

**Decision:** This replaces "Where it goes" in [2026-12-24](2026-12-24-truck-gas-and-store-stops.md). A stop goes where it adds the least
driving and nobody on the route is reached later than without it. Being inside a visit's window is not enough. Visits keep their order.

- **SiteOne** goes on the first day, from the one on screen to a week from today, that has visits, room, and the store open. It is closed on
  weekends, on the six big holidays, and on the weekday beside one that falls on a weekend. The card names the day when it is another one.
- **A full day** gets the stop at 7:00 AM, as the store opens, before the first visit. The van leaves earlier than usual that day.
- **Gas** is wanted today, so it goes on the day on screen or not at all.
- **One technician** has a store at a time, whatever day their stop is on, until it is done, removed, or more than an hour past.
- **After an Optimize** each stop still to come that day finds its best place in the new order. One that fits nowhere keeps its time.

**Context:** Owner: "It should not disrupt the flow of the schedule that's currently existing", "what if it's 6 p.m. at night? Is it the next
day?", then "Yes" to these rules, with 7:00 AM as the answer for a full day.

**Reasoning:** The old rule asked only that a visit start inside its window. On the 17 weekdays from December 14 to January 8 it put
houses up to 22 minutes later on 3 mornings. The new one makes nobody later on any of them: 8 days had a gap, and 9 took 7:00 AM.
Adding a stop had also never worked on the live portal: its reads ran at once inside one transaction and undid each other.

**Revisit if:** the van's usual start is set before 7:15, SiteOne says when it closes for a holiday, or its Saturday hours come back.
