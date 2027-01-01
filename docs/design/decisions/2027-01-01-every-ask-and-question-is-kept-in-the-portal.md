# 2027-01-01: Every ask and every question is kept in the portal

**Owner:** To a plan of eight steps: "Yes." Step 5: jobs, questions and approvals are shared across both Claude accounts. Step 6: a list of everything he asked for, each item open until checked live.

**Decision:** The note of each piece of work (`chat_notes`) also holds `asks`: one line for each thing he asked for and each question put to him (`server/services/chat-note-asks.js`). A line never falls off because a save left it out. A note cannot be finished while a line is open or only built. A new question like one in another note comes back with his words.

**Context:** In 59 current chats, 15 mistakes were "done" said too early and 12 were work another chat had. One unbooked visit was asked about in at least four chats. The shared list of questions was a claude.ai page that only one of his accounts can open.

**Reasoning:** Both accounts already reach the notes, so this needs no new tool, page or key. The portal refuses the early "finished" by itself. A question that looks the same is shown and not refused, because only a reader can tell whether it is the same one.

**Limits:** The list holds what chats write. An item a chat never wrote down is not on it. Entries on the old page were not copied: the account this was built in cannot open it.

**Revisit if:** chats leave items off the list, or he wants to see it himself under Agents.
