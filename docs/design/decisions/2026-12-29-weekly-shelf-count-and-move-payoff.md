# 2026-12-29 — A weekly shelf count, and whether auto-dispatch moves paid off

**Decision:** The 5:30 AM email asks each Monday for a count of the ten products used on the most visits, lists each one until it is counted, and names a count more than 10% away from the stock number. The nightly auto-dispatch email says what past moves really saved, by the truck's GPS trips. A count that matches the stock number is now saved.

**Context:** Owner 2026-12-29, "build both the gaps". The stock check compares service reports with stock movements, and the audits compare a move with its own estimate. Neither one looks at the shelf or the road.

**Reasoning:** Ten products keep the count short, and ranking on the weeks before Monday keeps the list the same all week. A matching count used to be refused ("nothing to adjust"), so a correct shelf could never be told from one that nobody counted. For a move, the visit's real added driving is the trip in plus the trip out, less the estimated drive between the stops around it. The old day was never driven, so its side stays the estimate. A visit with a missing trip is left out and counted as not measured, never guessed. Both are read-only and cost $0.

**Revisit if:** most moves cannot be measured, or the list of ten is too long to count every week.

**Changed 2027-01-01 (owner: "Yes"):** a move to another day is judged by its day and technician, not its hour. The night re-plan changes the hour of most visits before they are done, and a new hour used to count as "moved again afterwards", so the email of 2026-12-31 measured 0 of 16 moves. A move inside one day is still left out when its hour changed again.
