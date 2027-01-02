# 2027-01-01: Chats stay quiet when nothing changed, and his corrections are one weekly number

**Owner:** To a plan of eight steps: "Yes." Step 7: chats message him only when something changes for him. Step 8: corrections become broad checks, with one weekly number, aiming to halve his corrections in two weeks.

**Decision:**
- When an event wakes a chat (a review, a test result, a helper's report, another chat), `scripts/agent-mistake-reminder.js` tells it to write to him only if something is merged or live, broke, needs his answer, or all is done. Otherwise it ends with one line of at most ten words.
- `scripts/mistake-score.js` gives the number: corrections logged in the last 7 days. It was at least 136 on January 1, 2027. The goal is 68 or fewer by January 15. The Monday score opens with it.
- The Sunday job takes the week's most common kind, finds real cases and widens the check that should have stopped it.

**Context:** Of the 136, 55 were "hard to follow or asked again" and 48 "did not look first". In December a written rule alone let 4 of 5 mistakes back in. A check let 1 of 10 back where it looked, and 5 more came up where it did not.

**Reasoning:** The note comes at the moment a chat is about to write, and only then. It does not read or stop the message, which he decided against on 2026-12-28. The number uses the log that exists.

**Limits:** The count is a minimum: each chat logs its own. The log began on December 29, so the first week is short and the real number was higher. A chat opened outside this repository gets no note.

**Revisit if:** a chat stays quiet about something he needed to know, or the number has not dropped by January 15.
