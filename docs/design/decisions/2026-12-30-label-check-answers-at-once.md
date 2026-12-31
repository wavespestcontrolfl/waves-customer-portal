# 2026-12-30: The EPA label check answers at once and asks EPA behind it

**Decision:** Schedule, the job card and Inventory use the last answer EPA gave about a label when it is under 7 days old, and ask EPA again behind the reader. The next read has the new answer. Owner: "I don't think EPA labels are really changing much. I think we extend 24 hours to probably 7 days."

**Context:** Each check finds the registration, then downloads and hashes the whole label. In production the first six check lines on Schedule took 2.7 seconds when a check was due and 0.26 seconds when it was not. When EPA hung, they took 20 seconds.

**Reasoning:** The 7 days is the limit the check already had for an EPA outage (owner 2026-10-30), so there is one limit. The cost is one read: after EPA changes a label, the first read still shows the old answer. What does not change: approving a label always waits for EPA; a newer "changed" or "cancelled" beats an older "current", whichever server process found it; an answer 7 days old, or none, waits for EPA.

**Revisit if:** a changed label is acted on from the first read, or labels start to change often.
