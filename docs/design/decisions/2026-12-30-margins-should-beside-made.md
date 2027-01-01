# 2026-12-30: Pricing > Margins shows what each service should keep beside what it made

**Decision:** The services list of Pricing > Margins has two columns, Should and Made, in place of Yours and Buyer. Should is the goal: the live quote price of one sample home, the target minutes, 12 planned drive minutes (10 until [2027-01-01](2027-01-01-one-drive-time-12-minutes.md)), the pricing labor rate and the planned products at today's catalog prices. Made is the average real visit of the period, at the buyer's rate, visits billed $0 included.

**Context:** The owner approved a picture of it on 2026-12-30: "these are based on not pulling from our current numbers ... this is just what our goals are ... we're pulling in the inventory prices when we raise or low prices based on price match. And we swapped out if we change protocols."

**Reasoning:**
- Should never reads a visit (`server/services/planned-margins.js`; a test changes the visits and expects the same goals). A price match or a price change moves it at once.
- Lawn follows a product swapped in the program by itself, month by month. Pest, mosquito, roach, flea and rodent bait read the stored amounts for one visit, because their protocol cards give a strength and not how much a visit uses. A second copy of those amounts beside each card would be one more thing to drift, so `protocol-list-watch.js` raises a staff alert when a card and its list name different products.
- The sample home has no trees or palms: how many a usual home has is not on file. So tree and shrub counts no palm food.
- Termite bait is the yearly plan a new quote sells since 2026-12-02, not the quarterly program older customers keep. Cockroach is the one treatment sold to homes since 2026-12-27.
- Rodent trapping, bed bug and termite foam are the job a quote sells: the $350 job with its one trap check, one ready room treated twice, and up to 5 holes. Their minutes are owner rulings of 2026-12-02 and 2026-12-08.
- Owner 2026-12-30: one-time pest is a plan's first visit (same products), Bora-Care is a curative job on 1,500 sq ft, exclusion is one hole in 15 to 20 minutes (20 used, materials not counted), a bee or wasp nest takes about 2 gallons of Crosscheck mix, no trenching job has been done, and palm injection is left off.
- Made counts a visit under its service's name today, so the 2026 renames lose none.
- A product that lasts the whole job is counted once in a two-visit job.
- A service with a missing fact says which one, in red, and shows no figure. An unknown is never $0.
- Visits billed $0, and visits with no products or no time, are counted in the opened row beside the figure they affect. Under 10 visits, Made says "Few visits".
- The office bills of a month and the cost of free visits stay as they were. The kept-an-hour chart and the monthly breakdown of real visits went with the old list.

- Since 2027-01-01 the amounts and minutes of seven goals, the nest's 2 gallons among them, are in [a newer decision](2027-01-01-margins-goals-from-his-amounts.md).
- Since 2027-01-01 Made counts the truck's GPS minutes at each stop: [the decision](2027-01-01-made-counts-the-trucks-own-time.md).

**Revisit if:** the protocol cards get an amount for a whole visit; Should can then read them and the alert can go.
