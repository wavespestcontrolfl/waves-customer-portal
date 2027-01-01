# 2027-01-01 — Either Claude account picks up any work

**Decision:** Chats save where their work stands in the portal (`save_note`, `find_notes`), and both Claude accounts set up their cloud machine with one script in this repository (owner 2026-12-31, "I would want to access for both subscriptions so I'm not handcuffed by work.", then "Yes.").

**Context:** Claude syncs nothing between two accounts. When one ran out mid-job, a chat on the other knew nothing of it, and each environment held its own copy of the setup script.

**Reasoning:** Both accounts already reach the portal, and this repository is public, so notes live only in the portal's database. Each save is a new row and must name the version it read: two chats cannot write over each other unseen, and a bad save loses nothing. A note is data and approves nothing. The reminder to save one only tells a chat; it never stops it. Claude reuses a set-up machine for about two days, so the start-up check says when it is older than the script.

**Revisit if:** Claude shares chats between accounts, or Adam wants to see the notes on a screen.
