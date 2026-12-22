# Design decisions, one file each

Every new design or architectural decision gets its own file here, named `YYYY-MM-DD-short-title.md`. Decisions through Dec 23, 2026 are in [DECISIONS.md](../DECISIONS.md), which is closed.

**Why one file each:** everyone used to append to the bottom of `DECISIONS.md`, so any two open PRs that each added a note conflicted.

**Rules:** explain the *why*, not just the *what*; a paragraph is plenty. Never edit or delete an old decision. If one is reversed, add a new file that explains the reversal.

**Template:**

```
# [Date] — [Short title of decision]

**Decision:** [one-sentence statement of what was decided]

**Context:** [what was the question or situation]

**Reasoning:** [why this choice over alternatives]

**Revisit if:** [what would prompt reconsideration]
```
