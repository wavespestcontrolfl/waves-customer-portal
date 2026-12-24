# 2026-12-24: Every chart opens with a headline

**Decision:** Every admin chart opens with a short headline that says what it shows, then one gray line on what it is, over rounded blue bars that animate. The Agents page takes it first. The report charts (`Exhibit`) follow.

**Context:** Some charts opened with a big number ("$855") and others with a headline ("Google Business leads"). The owner wants one look everywhere: the headline, and the rounded animated bars.

**Reasoning:**
- A headline gives the point, so nobody has to work it out from a number. The total moves to the gray line.
- Fixed rules write the words from the chart's own numbers (`agentHeadlines.js` on Agents). When there are too few calls, a tie, or a cost with calls missing, the headline falls back to the plain total.
- A chart's name sits over the headline only where the card needs one, such as a model with its logo.

**Revisit if:** people look for the total first and miss it.
