# 2027-01-01 — Agents start the next approved step while a review runs

**Decision:** While Codex or the tests run on one PR, the agent starts the next step Adam already approved, without asking, on its own branch and PR. A finding on the waiting PR is fixed first. Nothing about the merge gate changes.

**Context:** A chat with more to do reported "no results yet" turn after turn, then asked whether to start the next piece. The owner: agents that "still have work left to do, should start in on the next step" rather than wait for Codex or CI, and "they shouldn't have to ask to start the next build if I've already approved it".

**Reasoning:** `waves-ship` §5 said to start the next PR after the merge, so agents waited. A separate branch keeps the waiting PR's reviewed commit unchanged, so its review does not start over. An idea nobody approved still needs a yes: this removes waiting, not approval.

**Revisit if:** waiting PRs go stale because the agent is busy on the next one, or two PRs from one chat keep conflicting.
