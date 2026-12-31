# December 30, 2026 — Late checks are done each morning

**Decision:** Each morning before 5:30 AM a Claude session reads `list_checks`, does the checks that have no answer an hour after their time and saves each answer with `answer_check`. It only looks things up: what needs a change, money or a message to a customer is saved as an answer that needs the owner. On a check that still has no answer, the card in Agents, Waiting says Drop, not Done.

**Context:** The owner asked what he should do when a chat misses its check. He was told a session would do the late ones each morning, that he would see only those it could not finish, and that the button would say what it does, because "Done" only clears it. He said "Yes."

**Reasoning:** "Done" read as if the check had been done. Drop is the word the other cards in Waiting use for ending something. It only takes the check off the list; an answer saved later brings it back. The session is a standing chat, because a scheduled task that starts a new chat cannot open this repository until the owner adds it by hand. It runs before the Morning Ops email, which names what is still late. No portal code runs it and no paid model is called.

**Revisit if:** the portal starts repeating Claude jobs itself; this one can move there.
