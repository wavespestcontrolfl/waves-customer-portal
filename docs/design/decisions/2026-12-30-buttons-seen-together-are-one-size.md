# 2026-12-30: Buttons seen together are the same size

**Decision:** On staff screens, buttons in one row, and the buttons one above another down a list, are the same width and height: as wide as the longest label needs, never narrower than 88px. It is part of rule 2 of the phone-first standard.

**Context:** A list drawn for Bids had Ask, Write and Pricing down its right side, each as wide as its own word. The owner: "Shouldn't the ask write pricing buttons all be the same size if they're like that? And that should be made a rule."

**Reasoning:** Different widths leave a ragged edge and make one step look more important than another. `ActionSlider` already gave a row of three or more one width, but it guessed too narrow for a word with wide letters, such as Renewed; it now allows more room. In a list, give each row's button `min-w-[88px]`, or more when its longest label needs it.

**Not covered:** full-width buttons, quiet text such as Cancel, and icon buttons.

**Existing screens:** change when next worked on.

**Revisit if:** a list needs one long label that makes every other button look empty.
