# December 31, 2026: A repeating job goes on the portal's list

**Decision:** A repeating Claude job goes on [the portal's list](../../claude-jobs.md), never straight into one Claude account as a repeating task. `scripts/agent-check-saved.js` stops a chat that schedules one. Two kinds may stay in an account, each with its line in the task: a watch on one thing that ends with it, and one the owner asked for there.

**Context:** Eleven jobs lived on one account. It reached 99% of its week, so none would run. They [moved to the portal](2026-12-31-the-repeating-jobs-move-to-the-portal.md). The owner was asked whether repeating jobs should always go there, never straight into one account, and answered "Yes, I think so."

**Reasoning:** The portal tries the second account when the first does not start, and a missed run shows. It changes [the earlier check](2026-12-30-a-scheduled-check-must-be-saved.md), which let every repeating task pass.

**Limits:** Hooks run only in a chat opened inside this repository. A new schedule on an existing task (`update_trigger`) is not checked. The line in the task is the chat's own word.

**Revisit if:** chats use a line that is not true.
