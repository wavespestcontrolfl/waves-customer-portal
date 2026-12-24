# 2026-12-24: Truck is a tab of Schedule

**Decision:** The Truck page moves into Schedule as a tab, after Schedule, for the office and technicians. On a phone its
Ready and Stops are the second row under the Schedule tabs. Truck leaves the Daily list and the office's phone Menu. A
technician's phone Menu keeps it with the other Schedule sections. Page search finds Schedule by "truck", "gas" or "low stock".
This replaces where 2026-12-23-truck-page.md put the page. What the page shows is unchanged.

**Context:** The owner asked whether Truck should be part of another section, and chose this over splitting it between
Schedule and Inventory.

**Reasoning:**
- Everything on it comes from today's route: the same visits, stock check and cart as Schedule.
- Inventory only knows the company's total stock, so a truck's load does not belong there.
- Old `/admin/truck` links open the tab, on the same truck and view. The view is `view=stops` there, because Schedule
  already uses `tab`.

**Given up:** Truck is two clicks on a computer instead of one, and the office's Schedule row has one more tab.

**Revisit if:** trucks get their own stock counts, mileage or upkeep. That could be a section of its own.
