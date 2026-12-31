# December 30, 2026 — Waiting shows only what needs him

**Decision:** Agents, Waiting opens with "N need you" and Start. Each card asks one question, says why it was asked, and its second button says what stays ("Keep reminders"), never "Drop". A deadline is red and first. Under it: To read, Claude is working on, Finished. A request leaves the list by itself when the records already show it as done, with what proved it, and Reopen puts it back.

**Context:** On December 30, 27 rows had a button and 8 needed him. Five read the same, and some were already done. His words: "They need to be clear, concise. I need to do everything from this screen." Then, to the page that showed this: "Okay, go."

**Reasoning:** Only a request that sets a value can prove itself: reminders paused, a lead's status, a document's words, a post taken off, a stock count. Every field it asks for must match, and one the check does not know keeps it waiting. Two texts, two charges or two restocks look the same as one, so those never clear. The words that say why (a reason, a note on a count) are not a value, so they need not match. A pause the portal made by itself, or one with an end, is not the owner's pause. A request put back is never cleared again.

These cards have no "Show details". When the short words leave something out, the card shows all of it, so a message, a cost or something that cannot be undone is never behind a tap.

**Edit (the same yes):** a card can have Edit beside its two buttons. What can change is a short list for each kind (`server/services/intelligence-bar/card-edits.js`): a lead's status, a new customer's name, phone and address, a message's words, a stock amount, a document's wording. A kind that is not on the list has no Edit. Who or what the card is about is never on it. Save makes a new card from the records as they are now and ends the old one, so he approves only what a card showed him. That is one tap more than the picture he approved, where the fields were open on the card.

**Answers (the same yes):** when a chat's check needs him, it must ask one thing in one line, with up to three answers to tap. "Ask for something different" under a card keeps his words on the request. Both leave "need you" and show under "Claude is working on" as "Answered, waiting for Claude", with the time. Chats read them with `list_checks`. His words are information: they approve nothing, and a change still needs its own card. A question the chat writes again makes the old answer count no more. Choices are buttons, not the round marks in the picture, because staff forms have none.

**Done for you (the same yes):** two kinds happen without a tap, and only these (`server/services/claude-done.js`). A lead's status that the records prove: its quote went out or was opened, or it repeats an open lead by the nightly sweep's rule. A new draft of a step-by-step procedure when no draft waits and the words near the edit hold no number and nothing about pay; policies and forms always ask. At most ten an hour, then cards. Each is listed with Undo, which works only while the record still holds what Claude wrote. What he undid once always asks after that. Undoing a lead's status does not change the ad reports, and the row says so. His yes also named a phone that matches a customer; that still asks, because a customer can want a second service.

**Use this answer next time (the same yes):** a switch above the choices keeps the answer he taps for that topic. The next chat that asks about the topic, with that answer among its choices, gets it and he is not asked. It shows only on a question about how something looks or reads (charts, titles, wording, layout), and never on one with a word about anything that is always his (money, messages, customers, visits, deletes, logins, public pages, law, safety, products), and the words are looked at again each time an answer would be used. Only a tapped answer is kept, never his own words. An answer runs out after 90 days. "Answers Claude uses" lists them with Remove.

**His answer starts Claude (the same yes):** the chat it starts holds a key that the server lets only look up and ask, so nothing it reads can make it change a record. The row says "Claude is starting", "Claude is on it" or "Not picked up". Off until he sets up the start key ([how](../../claude-jobs.md#his-answer-starts-claude)).

**Revisit if:** a request clears that he still wanted, or he reopens more than one in ten.

How wrong taps and staff fixes teach the AI: [corrections teach the AI](2026-12-30-corrections-teach-the-ai.md).
