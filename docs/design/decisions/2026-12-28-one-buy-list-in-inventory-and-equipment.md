# 2026-12-28 — One Buy list, opened from Inventory and Equipment

**Decision:** Inventory's Order tab is called Buy, and Equipment has a Buy tab that shows the same list. The list has To buy, Deciding and All. A line can hold a price, a store link and what it is for. Tapping Bought on equipment opens the Add to Equipment form with the name filled in.

**Context:** Adam asked what past work said to buy and never bought, and for a place to keep it (owner 2026-12-28). Those items sat in old chats. The Order list already held things that are not in stock records (`item_asks`), so it was extended instead of adding a second list.

**Reasoning:** Deciding keeps a suggestion apart from something Adam said yes to. Only To buy counts in the number on the tab. Technicians see the same tab with their own asks, and are never sent the price, the store or Deciding. The address of the tab stays `tab=restock`, because alerts already sent link to it.

**Revisit if:** the list should place orders itself. Today nothing on it is bought until a person buys it.
