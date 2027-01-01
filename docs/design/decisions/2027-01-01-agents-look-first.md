# 2027-01-01: Agents look first, and answers are checked

**Owner:** "How can we get agents to stop guessing ... if stuff's already in the portal, like the VIN where they can look up the gas tank, they should be looking this up." Then, to the four steps below: "Yes, and build all 4."

**Decision:**

1. **One search.** `look_up` takes his question and names the look-ups and screens that hold the answer. Fifty questions he really asks are a test on every change. A truck is found by "van", and by a word in its notes or specs. A truck's VIN and tank size are fields in its specs (`vin`, `gas_tank_gal`), and the gas card reads the size there. With no size it says so and asks Google nothing.
2. **A failed search becomes work.** `report_missing_fact` saves what the portal does not hold, without a bell. The nightly job (`facts-nightly`) works the list off.
3. **A check on every answer.** When a turn ends, `scripts/agent-proof-check.js` compares the figures and guesses with what the chat looked up. It only counts at first. Once under 5% of what it catches is a false alarm, it sends a chat back once to look.
4. **A nightly comparison** of facts kept in two places. A new difference goes to him once.

**Reasoning:** The rule against guessing was already written (2026-12-28) and was still broken daily, so more words would not help. The VIN was only in a note that no search read, and the code held its own guess of the tank. Looking must work before guessing can be refused.

**Limits:** The check reads words, runs only in chats opened in this repository, and runs after the answer is on his screen. One chat cannot read another's, so each chat checks itself, and the sentences it catches are kept in the portal for the nightly job.

**Revisit if:** false alarms stay above 5%, or chats reword guesses to get past the check.
