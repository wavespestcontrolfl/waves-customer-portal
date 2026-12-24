# The Alerts page is retired; its work is in Notifications

**Decision.** `/admin/alerts` is gone. The Alerts card on Dashboard Reports and the three waiting rows on Dashboard Overview are gone too; today's numbers and the charts stay. A row in Notifications carries the buttons for its work: Call, Text (or Send, for an estimate that never went out), View, Order or Fix, and Done. Call rings with one tap on these rows. Text opens in the row, already written and editable, and goes out on Send. A sent text closes the row. The full list of overdue visits, with unbilled completed stops and stuck card charges, moved to Schedule follow-ups. Old links open Notifications, and `?tab=dispatch` opens the Schedule board, which already holds the board's cards.

**Context.** Owner 2026-12-24: "we're canceling, we're removing the whole alerts page. Everything's going to admin notifications", "no pop-ups. It's click to call", and "make sure these admin notifications have some way to be checked". Draft invoices and the 30-minute first-contact count were scrapped the same day. How each notification clears itself is in [the note on the server half](2026-12-24-work-rings-and-clears-itself.md).

**Reasoning.** The same work showed in three places and none of them cleared by itself. Notifications ring once by name, so the list of older overdue visits needed a page: Schedule follow-ups already holds missed bookings and visits on hold. When a send may have reached the phone, Send stays off, because a second tap could text a customer twice. An estimate that needs an answer first (a block, a palm count, several versions) is left to its own page.

**Revisit if** the second technician gets work notifications: Text and Call are office only today.
