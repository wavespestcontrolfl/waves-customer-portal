# 2026-12-24 — A health mark counts only while it is still true

**Decision:** The nightly job that marks customers (a competitor mentioned, a failed payment, no replies) also clears each mark once its own rule no longer finds it. "Days since the last visit" is no longer a mark: the health score checks that against the plan's own rhythm. Marks from the AI text check, retired on 2026-10-28, no longer count.

**Context:** Marks were set and never cleared. One old text or one late visit kept a customer "at risk" for good, so most of the "may cancel" list was wrong. A notification that reads that list went live on 2026-12-24 and showed it.

**Reasoning:** The rule that sets a mark is also the one that knows when it is over, so there is no separate expiry to keep in step. A rule that could not be read clears nothing.

**Revisit if:** a customer who left was cleared from the list shortly before.
