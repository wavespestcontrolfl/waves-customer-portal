# 2026-12-30: The cancel window offers both linked jobs, or only this one

**Decision:** When a visit is linked with others that day, Cancel appointment lists every job with its time and price and ends in two equal buttons: "Cancel both" and "Cancel lawn only". Three or more read "Cancel all 3". Neither is the default. Nothing can be pressed until the window knows whether another job is linked.

**Context:** Owner: "if they're linked, shouldn't they be canceled together?" He said yes to the whole plan on 2026-12-30, with one text for both and one late-cancel fee for each home and day, the higher one.

**How it works:**
- All of the jobs shown cancel, or none. If one was moved, started, finished, unlinked or given to someone else since the window opened, it says so and shows the list again.
- One text names the jobs. A job that texts different people keeps its own text.
- One late fee, on the job with the higher one. If that card is declined the office follows up as today, and the lower fee is not charged instead.
- "Both" is for this visit only. It never ends the other job's plan.
- A technician gets "both" only when every linked job is theirs. The office gets one bell.
- Skip, hold and no-show stay one job at a time.

**Where:** one shared window for the office and technicians, opened from the visit panel, the phone visit sheet and Edit appointment (`CancelVisitDialog.jsx`, `linked-visits-cancel.js`, `GATE_LINKED_VISITS_TOGETHER`).

**Revisit if:** the office often cancels both and then books one of them back.
