# 2027-01-02: Chats move at 80%, not 70%

**Decision:** A long job moves to a fresh chat when its chat is about 80% full, counted against 400,000 tokens, so at about 320,000. This replaces the 70% in [Chats move before they fill up](2027-01-01-chats-move-before-they-fill-up.md). The rest of that decision stands.

**Context:** Asked "Should chats move at 70%, or 80% as I recommend?", the owner said "Do whatever you recommend."

**Reasoning:** A fresh chat already holds 36% to 47% after it has taken over, so moving at 70% left little room to work and meant more moves. A chat is condensed at about 367,000 tokens, so 320,000 still leaves room for a good note. `get_session` can show a size of 1,000,000 for a chat that is condensed at 367,000, so a chat counts against the larger size only when it is also condensed later.

**Revisit if:** chats are condensed before they have handed over, or the mistake lines show more mistakes well before 80%.
