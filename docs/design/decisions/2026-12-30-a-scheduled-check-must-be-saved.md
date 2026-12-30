# December 30, 2026: A scheduled check must be saved first

**Decision:** A chat cannot schedule a one-time task until the task says where its check is: the id of a check saved in the portal, or a label that says it is the chat's own follow-up, could not be saved, or is not a check. `scripts/agent-check-saved.js` stops the others and says how to save one.

**Context:** [Checks are answered in Agents](2026-12-30-checks-are-answered-in-agents.md) was a written rule. A chat missed it the same night. The owner asked how to make sure chats use it, and said yes to this stop.

**Reasoning:** It reads the task, not the chat. A stop that looks for words like "I'll check at 7" in messages was not built: the owner skipped a message checker on December 29. Repeating tasks pass, because they are standing jobs. The label is the chat's own word; nothing checks that the id is real.

**Limits:** Hooks run only in a chat opened inside this repository. Moving an existing task (`update_trigger`) is not checked.

**Revisit if:** chats use a label that is not true, or promised checks still go missing.
