# 2026-12-25: Each truck has its own stock

**Decision:** The Truck tab knows what is on each truck. **Stock** is a new last block: each product counted on that truck, with how much is left. **Count**, on a product under Load or Stock (or Low, the first time), takes one number. Load then lists only what the truck still needs for the day. The office can count any truck, a technician only their own.

**Context:** The owner asked for stock per truck. Until now Load listed everything the day uses, even what was already on the truck. This is the "Revisit if" of 2026-12-23-truck-page.md.

**Reasoning:**
- One count per product is the only new work. After it, the amount follows what is already recorded for that technician: purchases, garage transfers, losses, and what their visits used.
- A count never changes the company's total. That total still decides what is Low and what gets ordered, so there is no second stock to keep right.
- Nothing is guessed. A product never counted on a truck is listed in full under Load, as before. One moved in a unit that does not convert has no amount.
- A visit done before the count and closed out after it is not taken off twice, the same rule the company's count has.
- A count belongs to the truck it was taken on, and is refused if the office gave that truck to someone else meanwhile. A technician who changes trucks starts without counts.
- Counting is optional. Nothing reminds anyone, and nothing stops when it is not done.

**Not covered:** Moving stock between trucks has no button yet; the garage transfer the server already has does count. A purchase nobody's name is on goes to no truck. A product no visit needs that day and never counted has no Count button here.

**Revisit if:** counts drift from what is really on the truck, or the owner wants orders to follow each truck's stock.
