# The nightly job restores look-ups that drop out (owner 2027-01-02)

**Asked:** "Should I put the visit tips look-up back, and let the nightly job check and restore others that drop out, without asking you each time?"

**Adam:** "Do whatever you recommend." The recommendation was yes to both.

**Why:** a screen on the reviewed list drops out when any code behind it changes, even a date helper. The visit tips dropped out on December 24 and nobody noticed for a week. On January 1, hours after it was compared again, a faster date formatter dropped it a second time.

**The rule:** the nightly facts job compares the code behind each `stale:` screen with the code that was signed, and signs it again. Only for a screen that was approved before, and only while it still just reads and returns the same kept keys. It goes through review and the full tests like any change.

**Not covered:** a new screen, a screen that returns more, and every change tool. Those still need a person.
