# 2027-01-01: A failed search says so, and his words find ours

**Owner:** "I'm sick of telling AI that we have access to this or this or this." Then "Yes." to eight steps, the third being: one search that covers records, his decisions, live switches and other chats' work, where a bad search gives an error, not "nothing found".

**Decision:**

1. `scripts/ask-first.js` finds code by what a file's top comment says as well as its name, and shows the best ones even when not every word matches. Rare words count for more. "How far out" finds the ETA, "van" finds the truck (`SAME` in the script).
2. It also shows the page of fact homes, whether matching switches are on now, and other chats' notes.
3. When nothing matches anywhere, it says the search failed and ends with an error code.
4. Every tool the portal gives Claude refuses an input it does not know, and the answer lists the inputs it takes (`takes`). `mcp-admin-wrong-input.test.js` sends a wrong input to all of them.

**Reasoning:** "arrival minutes" and "GPS ETA text reply" found no code, so a chat asked him how far out the truck was. `find_notes` ignored a wrong input name and answered with no notes, which reads as "there are none". On 16 questions chats got wrong before, the old search reached the answer in 11 and the new one in 15.

**Limits:** The list of same-meaning words is short and written by hand. The switch and note parts need the portal; without it they say they could not be read.

**Revisit if:** a correction shows his word and ours still do not meet: add the pair to `SAME`.
