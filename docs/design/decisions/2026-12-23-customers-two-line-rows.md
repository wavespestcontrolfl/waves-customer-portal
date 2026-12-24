# 2026-12-23: Customers rows take two lines, with the WaveGuard shield beside the score

**Decision:** The WaveGuard shield sits right after the health score at every width, so the WaveGuard Tier column is gone.
On a phone a row is the name, score and shield, then the street and city with the next visit on the right. A customer with
no visit booked shows nothing there, on a phone or a computer. New and Duplicates share one row above the search, and the
result count shows only while searching.

**Context:** The owner asked for the shield beside the score and for less text on the list, compared two layouts with the
old one, and chose this one with the unbooked visit left blank.

**Reasoning:** The shield sat alone on a third line. The page title already says Customers, the list's footer already has the
total, and the address link still opens the full address in Maps. Six customers fit on the owner's phone where three did.

**Given up:** the state and ZIP on the phone row, the words "Not scheduled", and hiding the tier from the column picker.

**Revisit if:** the office misses customers who need booking because the space is blank.
