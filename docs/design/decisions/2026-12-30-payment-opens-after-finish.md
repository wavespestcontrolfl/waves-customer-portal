# December 30, 2026: The payment screen opens after Send and finish

**Decision:** When a finished visit leaves a bill to pay, the payment screen opens by itself, on a phone or a computer.

- **Don't charge saved card ticked:** nothing is held, so it opens at once. That visit has no 60-second undo, and its report is always previewed first.
- **No card on file:** the text still carries the payment link and still waits its 60 seconds. The payment screen opens when it goes out, unless something else is open. Then the visit's row on the green strip says "payment due".
- Closing the screen finishes the visit when the customer has the link. When no link went, the row stays.

**Context:** The owner approved this on 2026-12-30 ("This works.") from a drawing and a list that named the lost undo and the link still being texted.

**Superseded:** In `2026-12-23-finish-goes-straight-to-the-next-visit.md`, that the payment step does not open by itself after a held send, and that a bill whose link was texted leaves nothing to do.

**Revisit if:** the screen interrupts the next stop.
