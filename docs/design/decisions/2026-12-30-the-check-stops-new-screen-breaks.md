# 2026-12-30 — A check stops new breaks of the staff screen rules

**Decision:** `scripts/check-static-ratchets.js` compares each changed staff screen with main and fails when it gains an em dash, emoji, inline text under 14px, yellow or amber box, `secondary` or `danger` button, browser pop-up, or sentence under a label. An agent chose this under the "settle small things yourself" rule; the owner asked for the review of the screens, not for this check.

**Context:** A read of every staff screen on Dec 30 found about 1,100 old breaks. Files marked `admin-ui-standard: v1` were already guarded. The rest were not, so a cleanup could be undone by the next change.

**Reasoning:** The comparison is with main, not with a list of numbers in a file. A cleanup lowers the count by itself, two cleanups never conflict on the list, and a merge cannot turn main red. A new file may hold only what the same change took out of another file word for word, so a large screen can still be split. The sentence rule reads five kinds of allowed sentence from a comment, because code cannot tell a warning from an explanation. The sentence on a switch counts too, since the switches changes merged later that day. Checkboxes and circles are not counted here: `check:domain-rules` already blocks them.

**Revisit if:** it blocks wording that is right, or the old counts reach zero, when a plain ban is simpler.
