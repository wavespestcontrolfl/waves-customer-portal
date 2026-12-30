# December 30, 2026 — The Agents tabs follow the admin rules

**Decision:** The Needs you tab in Agents is called Waiting. Its two lists, and Checking, show their last copy at once, locked until the server answers, and are drawn together so nothing moves. An empty tab says "All done". A check links its chat only when it needs the owner, on a line tall enough to tap.

**Context:** The owner asked to see the screens and said: "make sure that you're following the admin UI rules and anti-slop UI rules." The first version had a two-word tab name, a "Nothing to check" line, bare "Loading..." text and a small chat link on every row.

**Reasoning:** Section names are one word with no exceptions (rule 9), and other screens already say "Waiting for you". He does not reopen finished chats, so a chat's name on an answered check is a label nobody acts on (rule 17). The address stays `?tab=needs-you`, so saved bells still open it. This renames the tab in [Approvals moves into Agents](2026-12-30-approvals-moves-into-agents.md); the rest of it stands.

**Revisit if:** the owner prefers another name for the tab.
