# The company brain

Owner, 2027-01-01: the most important thing is "adding stuff to the company brain from chats that's useful like this, that we can reference moving forward for blog posts or for Waves Insider or whatever it may be. Protocol, briefs, whatever it may be."

The company brain is the portal's knowledge base. A useful thing found in a chat is lost when the chat ends unless it is saved here.

## Before you write

Search first with `search_knowledge_base` (a few key words, not a whole sentence), for any blog, post, Waves Insider issue, Brief, SOP or protocol. Use what is there and its source. Do not research it again.

## What to save

Save it when all four are true:

1. Someone will want it again: it answers a customer's question, gives a post or article its point, or changes what a technician looks for.
2. You opened the source and can copy its exact words.
3. It is not there already. Search first. If it is there and out of date, correct that entry.
4. It names no customer. This repository is public.

Do not ask Adam whether to save an outside fact. Say in one line what you saved. Something only Adam knows is his: save it only in his words.

## Where it goes

| What you found | Where |
| --- | --- |
| A fact with an outside source (a university, a label, a government page, a maker) | `server/services/email-division/chat-facts.js` |
| What Waves does or does not do, said to customers | Company facts on the Knowledge page. Write the line for Adam: only he approves it there |
| A product, rate, step or field rule | Every place in [one change, every place](one-change-everywhere.md) |
| A ruling by Adam | Its own file in `docs/design/decisions/`, and [what's true now](whats-true-now.md) if an agent would get it wrong without it |

## How to save a fact

Add it to `chat-facts.js`. `fact-register-data.js` explains each field.

- `quote` is the source's own words, and `content` says no more than they do. A number Waves counted says that Waves counted it, and from what.
- Give `expiresOn` to anything that changes, such as a count, a season's rule or a price. It leaves the brain on that day, so old numbers are never quoted.
- Leave `newsletter: false` off only when the newsletter may state it.
- Keep `content` under 460 characters. Customer drafts cut it there. They also skip a fact that says "Sarasota County", "Manatee County" or "Charlotte County", because those words mark a local fertilizer rule. Write "in Sarasota, Manatee and Charlotte counties".

Put it in the pull request you already have open, or gather the chat's facts in one small one before the chat ends. It is in the brain after the release, at the next daily sync.

**No repository in this chat:** save it with `save_note` under a name that starts "company brain:", with the source's words and link. A chat that has the repository looks for those with `find_notes` when it adds facts, moves them in, and marks the note finished.

## Who reads it

| Reader | How |
| --- | --- |
| Ask Waves, and any Claude chat | `search_knowledge_base` |
| The blog writer | The same search |
| The newsletter writer | Every fact without `newsletter: false` |
| Waves Insider | Its own list, `server/data/pest-insider-facts-v1.json`. Copy a fact and its source there when an issue uses it |
| Briefs, SOPs and protocols | Whoever writes them searches first. They do not change by themselves |
| Text and email drafts to customers | Only when nearly every word of the customer's message is in the fact, so seldom. Do not count on it |
