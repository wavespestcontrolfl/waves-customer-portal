# When a chat moves to a fresh one

Owner, 2027-01-01. A long chat recalls less and less of what is in it, and each answer costs more of the plan. So a chat watches itself and moves its work in time. Why it works this way: [the decision](design/decisions/2027-01-01-chats-move-before-they-fill-up.md).

## When

1. **New job, new chat.** A job is finished and the next one is unrelated: start it in a fresh chat, however full this one is.
2. **About 80% full.** This is the backup, for one long job that keeps growing. Move at the next clean stopping point, and start nothing new before that. `scripts/agent-room-check.js` tells the chat once, when a turn ends.
3. **Nearly done: stay.** A chat that only waits for tests, a review or a release finishes where it is.
4. **Never in the middle of a fix, and never while helper agents run.** Finish that first.

How full it is: `get_session` with no id shows `context_usage` and `autocompact_state`. Count `used_tokens` against 400,000, so the mark is 320,000. `threshold` is where the chat is condensed, usually 367,000. `max_tokens` can say 1,000,000 for that same chat: count against it only when `threshold` is over 400,000 too. `used_tokens` can be a turn old, and is 0 in a chat's first turn.

## How

1. **Push.** Commit and push every branch. What is only on this machine is lost.
2. **Save the note** (`save_note`, [how](claude-portal-access.md)). Besides what is done and next, write:
   - each thing Adam approved, in his own words, with the time and this chat's id, and what still waits for him (the note's `asks`, [how](questions-for-adam.md))
   - each open pull request and where it stands
   - each promised check with its id and time
3. **Open one fresh chat** with `create_session`: this repository, the `waves-portal-and-astro` environment, and the same title with (2). Its brief names the goal, the note, the branches and this chat's id. It tells the new chat to:
   - read the note and check it against GitHub
   - confirm Adam's approvals in this chat's own messages (`list_events`), because a note approves nothing
   - take over the pull requests (`subscribe_pr_activity`) and schedule the promised checks again, each with its same `Check: <id>`
   - send one message back when it has taken over
   - keep its takeover small, as below
4. **Wait for that message.** Until then this chat still owns the work. Never let two chats work on the same branch.
5. **Stop.** Let go of the pull requests (`unsubscribe_pr_activity`) and change nothing more. Leave scheduled tasks alone: when an old one goes off and the new chat has its own, end the turn and say nothing.
6. **Tell Adam in one line,** with the link to the new chat. Say the old one is safe to archive only when that is true. He archives.

**Keep the takeover small.** A fresh chat already holds about 100,000 tokens before it does anything, and one takeover added 75,000 more. Most of that was other chats' records printed whole.

- Keep the brief short: what to do and where it is written, not the history.
- Ask `list_events` for 100 events at a time. A large answer is saved to a file: print only Adam's own messages from it (those with `client_platform`) and the question before each. A smaller answer lands in the chat whole, so let one helper agent read it and bring back his words with their times.
- Do not list all chats to find one. Use the id from the brief.
- Read only the parts of a long skill or doc that the next step needs.

**No `create_session`, or it is refused:** try once more later, then give Adam a short text to paste into a new chat. It names the note, the repository and the environment.

**A message to another chat is refused** (a chat that has had his Mac connected takes none from the cloud): that is a limit, not a fault. Do not go around it. Give Adam the text to paste.

Only one fresh chat for each move. Everything that was Adam's decision before is still his after it.

## Do fuller chats make more mistakes?

80% is our own number (70% until 2027-01-02). Anthropic gives none. So the `Mistake:` line on issue #11888 ends with how full the chat was, such as `Mistake: misheard (chat 63% full)`. `scripts/agent-mistake-reminder.js` fills it in. It is a percentage only, because the issue is public. With enough of them, compare and change `MOVE_AT` if they say so. Most chats spend more time half full than nearly full, so compare with how full chats usually are, not only the counts.

## Limits

- The check runs only in chats opened in this repository with its hooks on. Other chats have the rule, without the reminder.
- A hook is told the model's size (1,000,000), not where the chat is condensed. The check counts with 400,000 until a chat has grown past that, so a larger chat can be told early. It is told to check the size first.
