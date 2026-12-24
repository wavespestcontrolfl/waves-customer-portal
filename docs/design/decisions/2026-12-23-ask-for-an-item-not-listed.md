# 2026-12-23 — Ask for an item that is not listed

**Decision:** a technician's ask for something that is not in Inventory or Equipment is its own small record (`item_asks`), shown as its own kind of line on the Order list.

**Context:** the Order screen could only ask for a catalog product. Equipment had no way to ask at all. The two existing homes were the restock request and the Message office chat.

**Reasoning:** every reader of `product_restock_requests` (receipts, carts, automatic ordering, stock counts) needs a catalog product, so a request without one would have to be handled in each of them. The chat goes to the owner login only and has no count, state or answer. A separate record leaves both alone and reuses the chat's photo code and screens. Adding the item does not close the ask, because it still has to be bought. A technician is never told that a product exists but is hidden from them; only the office line says so.

**Revisit if:** asks need amounts in stock units, vendors or carts. By then the item is in Inventory and the normal request does that.
