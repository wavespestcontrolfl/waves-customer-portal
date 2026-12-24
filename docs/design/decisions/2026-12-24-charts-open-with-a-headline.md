# 2026-12-24: Every chart opens with a headline

**Decision:** Every admin chart opens with a short headline that says what it shows, then one gray line on what it is, over a rounded blue chart that animates. Things compared with each other are bars. Days and hours are one smooth line. The Agents page takes it first. The report charts (`Exhibit`) follow.

**Context:** Some charts opened with a big number ("$855") and others with a headline ("Google Business leads"). The owner wants one look everywhere: the headline, and the rounded animated bars.

**Reasoning:**
- A headline gives the point, so nobody has to work it out from a number. The total moves to the gray line.
- Fixed rules write the words from the chart's own numbers (`agentHeadlines.js` on Agents). When there are too few calls, a tie, or a cost with calls missing, the headline falls back to the plain total.
- Six cards of day bars side by side looked messy to the owner, so a run of days is a line. It names its last, highest and lowest point, and a tap names any other. A ranking starts as five rows.
- A chart's name sits over the headline only where the card needs one, such as a model with its logo.

**Revisit if:** people look for the total first and miss it.
