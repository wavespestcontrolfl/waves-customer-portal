# 2026-12-30: Each truck has its own stock count

**Decision:** Once a second truck has its own technician, the product list shows the company total with each truck's amount under it. The stock form names the truck a change is for, and has a new type, Move to another truck. With one truck, every screen stays as it was.

**Context:** Owner, 2026-12-30: "Yes." to the plan page "Give each truck its own stock count", before a second technician drives alone. One company number would hide that one truck is out while the other has plenty.

**How it works:**
- The trucks come from Equipment: a vehicle in use, with one working technician. There is no switch.
- It starts by itself, once. Everything counted so far is with the technician who was using stock, and the other truck begins at zero.
- A truck's amount is worked out from the stock history (`server/services/truck-stock.js`). There is no second balance to keep.
- Stock that names nobody asks which truck got it. It is never guessed, and a truck cannot be counted while the question is open.
- Counting a truck sets that truck, and the company total becomes the trucks together. A technician's count of their own truck changes no company stock; a mismatch shows in red and rings the office.
- A truck is low at the number the office typed for it in Edit, or else at what that technician's visits booked in the next 7 days take. The office's Low Stock and the low-stock bell include a truck that is low.
- A technician is sent only their own truck's amount and low state: product list, Order, Forecast. The company total less their own would give away the other truck's.
- A technician's job card, Ask Waves, truck cards and Lawn Guides read the stock on their own truck. The close-out forms go by the technician's own truck too, but hold back only what the company has none of, which is exactly what the server would refuse.
- The Monday list checks each technician against their own truck, and says what the other truck can spare before it says buy.
- A count, loss or correction for the whole company is refused while there are two trucks, in Edit, New product and Ask Waves: it names no truck.
- What no truck explains, such as the stock of a driver who left, shows in red. What a count finds comes out of it, and the rest stays in the total until every truck has been counted.
- Finishing a visit never waits on a truck's count. It follows the same rules as before.
- A truck page lists what was counted, moved or bought, and what today's visits use. The company's whole list at the start would bury them.

**Rejected:** a third place called Shelf (owner: everything starts on the first truck), and copying the company's low limit to each truck, since a full bottle would read low.

**Revisit if:** the office answers "Which truck?" for most restocks, or trucks keep not adding up. Either means hand-overs are not being recorded.
