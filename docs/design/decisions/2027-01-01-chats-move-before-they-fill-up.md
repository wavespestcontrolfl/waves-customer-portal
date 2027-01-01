# 2027-01-01: Chats move before they fill up

**Decision:** Each chat watches how full it is and moves its own work to one fresh chat. A new, unrelated job always starts in a fresh chat. About 70% full is the backup for one long job. A chat that only waits for tests or a release stays. The steps are in [When a chat moves to a fresh one](../../chats-move-in-time.md).

**Context:** The owner asked whether one chat could watch all the others every 5 or 10 minutes and move them at a certain point, then what Anthropic recommends. To the plan above, with chats opening their own fresh chats and logging how full they were at a mistake, he said "Yes."

**Reasoning:** One chat watching the rest would fill up itself, use the shared GitHub limit, and cannot message a chat that has had the owner's Mac connected. A chat can always read its own size. Anthropic says recall falls slowly as a chat fills, gives no percentage, and advises a fresh start between unrelated jobs. Chats are condensed near 92%, so 70% leaves room for a good note.

**Revisit if:** the percentages on the mistake lines show that mistakes come earlier or later than 70%, or Claude starts doing this by itself.
