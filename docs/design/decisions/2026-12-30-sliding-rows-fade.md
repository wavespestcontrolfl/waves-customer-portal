# 2026-12-30 — A row that slides fades at the edge

**Decision:** On a phone, every row of tabs, buttons or boxes that slides in the admin portal goes pale at the side that has more. The office and technician views match. A row that fits has no fade. Tables, charts and slides shown one at a time are left out. Customer pages do not change.

**Context:** Owner, 2026-12-30, asked whether anything shows people who do not know that a row slides. The number boxes in Taxes got the fade first. Shown a close-up, they said: "let's make this a rule. But before that, I want to see some of the other lanes." Shown rows from Messages, Inventory, SEO, Settings and Taxes, they said: "These look good."

**Reasoning:** A cut-off word is a hint only when the cut lands inside a word. In Messages the last tab in view ends right at the edge, so the row looked complete.

**How:** One rule in `client/src/styles/tokens.css`, on the shared row classes. Any other sliding row takes `u-edge-fade`. A browser without scroll timelines shows no fade.

**Revisit if:** people still miss the tabs past the edge, or the fade makes a word hard to read.
