# 2026-12-23: Truck, a page for what each truck needs today

**Decision:** `/admin/truck` is a new page in Daily, for technicians and the office. A technician sees their own truck in
two views: Ready (missing, load, gas) and Stops. The office sees every truck, most short first, and opens one to the same
two views. The old Today page stays off the menus (2026-12-23-today-off-the-menu.md) and keeps the time clock.

**Context:** The owner wanted the Today section to be about low stock, gas, and what a technician needs at each stop, so
nobody drives back to the office or to a store; asked for another name; and asked for the office to see the technician
screens too.

**Reasoning:**
- Product, stock and order answers are the readiness check Schedule already makes, so the two pages cannot disagree.
- Nothing is guessed. "Ready" needs every check answered and a tool list for the truck. Gas needs a tracker reading from
  the last 24 hours. A gate code is missing only behind a keypad gate the office confirmed, with no code saved.
- Stock is the company's total, not the truck's: nothing counts products per truck yet. Low stock is shown but is not
  counted as short.
- Text and Message open the conversation. The page itself sends nothing.

**Not here yet:** stock per truck, loading the night before, gas stations and prices, a "ran out" button.

**Revisit if:** trucks get their own stock counts. Load and Short should then read those.
