# 2026-12-28: No automatic check on messages to Adam

**Decision:** We do not build a checker that reads an agent's message before it reaches Adam (owner, 2026-12-28).

**Context:** It was one part of a plan to stop repeated agent mistakes. It was to catch a question asked before, "done" or "live" with no proof, a bare PR number and an exact release time.

**Reasoning:** Word patterns were tried on 66 real messages from 17 chats, graded by the agent that wrote them. 9 of 21 warnings were right.

| Looked for | Warnings | Right |
| --- | --- | --- |
| "Done" or "live" with no proof | 2 | 0 |
| A bare PR number | 8 | 3, and it missed at least 5 |
| An exact release time | 4 | 3, and it missed the 2 clearest |
| A question asked before | 7 | 3 |

It is also not known whether a hook can stop a message before Adam sees it. The shared list ([questions-for-adam.md](../../questions-for-adam.md)) covers repeated questions instead.

**Revisit if:** new evidence shows a check that is right far more often, and that it runs before the message is shown.
