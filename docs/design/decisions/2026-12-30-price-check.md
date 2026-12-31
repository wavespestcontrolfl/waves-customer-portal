# 2026-12-30: Pricing > Margins > Price check says if a price is too high or too low

**Decision:** Margins has a third view, Price check. Each service, and each size of home in it, gets one answer: Too high, Too low, About right or Not enough data. Under it are the prices customers said other companies charge. Once a month one bell names a service that is newly too high or too low. Nothing here changes a price or contacts a customer.

**Context:** The owner asked for every service's price to be studied against opens, wins and margin (2026-12-30: "yes, build the price study and competitor prices", "and show me the UI too").

**Reasoning:**
- Fixed rules decide, in `server/services/price-study.js`. No AI is used, so it costs nothing and gives the same answer twice.
- It reads 12 months of decided estimates for one service. A bundle's answer says nothing about one price inside it.
- An estimate is compared with homes of its own size, because a bigger home costs more. Each size is split at its middle price, and a service adds up the comparisons of its sizes, never the raw counts. A one-time job is compared only with the same job, and a job with under 4 estimates is only counted.
- Too high: the higher prices win at least 15 points less often, by more than luck. Too low: the higher prices sell as well, and either 60% or more are won or the margin is under the 45% target.
- Under 10 estimates on either side is Not enough data. A loss nobody opened is not counted, unless the customer said no.
- The margin is the Buyer margin of the Margins screen, and has that screen's limits.
- Competitor prices come from calls already read for them, and from estimates the office marked lost to a competitor. Our own monthly price is beside one only when it was for the same customer and service.

**Revisit if:** the owner wants a price change offered in Approvals from here.
