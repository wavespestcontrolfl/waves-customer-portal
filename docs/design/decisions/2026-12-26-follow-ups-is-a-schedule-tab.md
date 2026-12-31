# 2026-12-26: Follow-ups is a Schedule tab with a count

**Decision:** Follow-ups is a tab right after Schedule, for the office only, with how many rows it holds: "Follow-ups 7". At zero the number goes and the tab stays. The second row, Day and Follow-ups, is gone. A closeout this phone saved but could not send is a row in "Not closed out", first, with "Not sent" in red and one button, Open. The office no longer has the "Closeouts not sent" block above the route. A technician has no Follow-ups tab and keeps that block. Older links to the Follow-ups view open the tab.

**Context:** The owner asked if "Closeouts not sent" and "Not closed out" were the same thing, then asked for "a tab next to schedule" with "a count of how many follow-ups there are", and approved the mockup on December 26.

**Reasoning:** The same visit could stand in both lists with nothing to say its closeout was already filled in. One row says so, and has no Missed button because the work was done. The count is plain text like the tab's name, not a new badge.

**What the count cannot know:** an unsent closeout is only on the phone it was made on, so two devices can show different numbers.

**Update 2026-12-30:** A closeout that did go out kept its copy, and so its red "Not sent", when the app closed or reloaded during the 60-second hold. Each scan of the device now asks the server about each saved closeout by its own key, and deletes the ones that finished.

**Revisit if:** the difference between devices confuses the office, or technicians get lists of their own to settle.
