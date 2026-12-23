# 2026-12-23: Customers narrows by its lists and the search, with no Filters button

**Decision:** The Customers list has one row of lists (All, Active, Leads, Owes, Risk, Past) and the search. The
Filters button and its popup are removed for the office and for technicians, and so is the No house note (Unnoted) list.

**Context:** The owner saw the lists, the search and the Filters button do the same job and called it "redundant and
messy".

**Reasoning:** For the office the search already understands tier, card, house note, last visit, health grade and risk
words ("gold", "no card", "no house note", "visited 90 days"). A technician sees only customers on their own visits, a
short list that a name finds.

**Given up:** an exact health score range, the 30-day churn percentage and the retention outcome; on a phone, the Z–A
sort and the column picker; for a technician, the tier and last visited filters.

**Revisit if:** the office misses one of these, in which case a search word is the first thing to try.

**Kept on the server:** the `no_house_note` list still exists in `customer-status-search.js`, with no screen using it. That file is
part of a hand-reviewed Intelligence Bar read (`/admin/customers`), so removing the line would drop the customer list from the
bar until someone reviews it again. Remove it with the next review.
