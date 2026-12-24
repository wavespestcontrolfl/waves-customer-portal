# 2026-12-24: Estimate filters are all in view, and Add all sits under the products

**Decision:** The Estimates list filters (All to Archived) wrap onto as many lines as they need instead of swiping
sideways. In the low-stock list, on Truck and in the office's cart, "Add all" is a full-width button under the products.

**Context:** On a phone the filter row ended mid-word at "Awaiting", which hid Reason, Won, Lost and Archived. The owner
asked to have all the filters on the screen, and for Add all to be at the bottom, as wide as the box.

**Reasoning:**
- A filter off the edge, with its count, is one nobody knows to look for.
- This is an exception to the swipe rule for filter rows in the admin UI contract, for this row only. Section tabs and
  action buttons still stay on one line.
- Add all comes after the products it adds, so they are read first.

**Given up:** the filters take about 100px more of the phone screen.

**Revisit if:** the list gets more filters than fit on three lines of a phone.
