# 2026-12-26: After a stop a new Order fixes, the cart shows Order alone

**Decision:** An order that stopped because a setting changed, it was a test run, it was not ordered in time, the cart changed, or the total went up shows why, and Order alone. Bought and Open come back only for a stop a new Order cannot fix: the product or its price, the store, a limit, the Mac, or a refusal. The price line also names the card when the store will charge one: "With tax, charged to" the saved card, in place of "With tax, pay at branch".

The Inventory page's To buy list follows the same rule: a line the portal can order says Order, which opens the cart and sends nothing itself, and Bought is under the opened line. A line with no price, from another store, or that an invoice already brought keeps Bought.

**Context:** The owner's order stopped when a setting changed, and the cart brought all three actions back. "why does the screen show bought open order, shoudnt it just be order now?" Then: "ok but check throighout all lanes that this is the case." The same day: SiteOne orders are to be paid with the saved card, because the second technician has no card.

**Reasoning:** This narrows [the one-row decision](2026-12-26-cart-actions-one-row.md): Bought and Open are for when Order cannot do it. The server says which stops those are (`cart-stop.js`), so the screen never guesses from the words. How it is paid is the store's own answer, read at its checkout, never the setting.

**Technician view:** a technician's own cart has no prices and none of these parts. The office's answer to a technician's Ask uses the same price line. A technician's own asks on the Inventory page still have no button.
