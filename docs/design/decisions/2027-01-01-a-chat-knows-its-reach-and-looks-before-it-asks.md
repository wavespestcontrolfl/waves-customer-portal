# 2027-01-01: A chat knows what it can reach, and looks before it asks

**Owner:** "I'm sick of telling AI that we have access to this or this or this." Then, to a plan of eight steps: "Yes."

**Decision:** Steps 1 and 4 of the eight.

1. Each chat starts with a list of what it can reach, from a real try at that moment (`scripts/agent-reach.js`): the portal and what it holds, whether it can make changes, GitHub, and the work other chats left open. It may not say "I can't" before it tried.
2. A question card or a picture is stopped until the chat asked the portal or ran `scripts/ask-first.js` after his last message (`scripts/agent-look-first.js`).

**Context:** Read on 2027-01-01: 59 current chats held 172 mistakes. In 67 the answer already existed: in our data (34), in his past decisions (21) or with another chat (12). One chat drew a box for him to type how far away the truck was, while the portal had its GPS. Of 15 lessons from October and November followed into December, 4 of 5 with only a written rule came back. Of the 10 with an automatic check, 1 came back where the check looked.

**Reasoning:** The rule to look first was written on 2026-12-28 and was broken daily. The list makes looking cheap; the stop makes it happen. This does not bring back [the checker of messages he refused](2026-12-28-no-automatic-check-on-messages-to-adam.md): that one judged words and was wrong too often. This one reads no words of the message. It sees only whether a search was answered, and it runs before the card is shown.

**Limits:** A question typed as plain text is not stopped. A chat can search for the wrong thing. Hooks run only in chats opened in this repository or in the `waves-portal-and-astro` environment.

**Revisit if:** chats search only to get past the stop, or his corrections of the kind "did not look first" do not fall within two weeks.
