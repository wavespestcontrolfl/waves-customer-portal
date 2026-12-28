# 2026-12-28: A model writes the Dashboard's headlines each morning

**Decision:** Once a day, in the 5:30 AM Morning Ops job, Claude Opus 5.6 writes the headline of each chart on the Dashboard's first screen, and says in that email which numbers look wrong and the likely cause. Other staff charts and every customer chart keep fixed rules.

**Context:** The owner asked for a model to look at the charts and write the headlines, and to check the daily numbers. This changes one point of [McKinsey-style charts](2026-12-28-mckinsey-style-charts-everywhere.md): that fixed rules write all the words.

**Reasoning:**
- Code still counts. The model gets finished facts (`server/services/dashboard-facts.js`) and may only quote them.
- Code checks each headline. One with a number, name, direction or "most" that its facts do not hold is thrown away, and so is one that gives a cause.
- A headline shows only while its chart has the numbers it was written from. After that the fixed rule's headline is back until the next morning, so a chart can never disagree with its words.
- Every chart keeps its fixed rule. That is what shows when the model does not run.
- It gets totals only, no customer names. It costs about $0.30 a day and stops at $0.50.

**Revisit if:** the written headlines are not better than the fixed ones, or most are gone by mid-morning because the numbers moved.
