# 2026-12-22 — The mic scrolls with its box, and invoice notes carry their buttons inside

**Decision:** A text box's mic and its recording bar sit inside the box's own scrolling area (`lib/rideWithBox.js`), so the browser moves them with the box. The recording bar floats over the page only when its box is off screen or something would cut the bar off or cover it. On the invoice form, the write-with-AI star and the mic are round buttons inside the Notes and Email message boxes (`BoxWithTools`), shown once the box is tapped and kept while it holds text.

**Context:** The owner, on a phone: "I see the microphone, it kind of jumps. It doesn't stay stagnant." And of the invoice buttons: "These should also be rendered like the other microphone UI. You can keep the star thing."

**Reasoning:** The mic was pinned to the window and a script moved it after each scroll, always a frame late. Nothing drawn that way can keep up with a phone's scrolling.

**Revisit if:** a screen needs a mic outside its box's scrolling area.
