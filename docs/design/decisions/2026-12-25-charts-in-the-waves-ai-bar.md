# Charts are asked for in the Waves AI bar

**Decision:** Asking the Waves AI bar for a chart, by typing, by voice or with a picture of one, answers with one chart card in the shared look: a headline, then a smooth line for time, rounded rows for a comparison, one number, or a table. **Pin** keeps it on the Dashboard's Overview, where **Unpin** takes it off. The separate "Ask for a chart" box on the Dashboard is gone.

**Context:** The owner asked for "Ask for a chart" in the same style as the other charts, and whether it should just be part of the Waves AI bar (2026-12-25), then approved the picture of it.

**Reasoning:**
- One place to ask. The bar already takes typing, voice and pictures, so the box repeated all three.
- The bar's AI picks the chart tool (`make_chart`); the chart builder that wrote the query before still writes it, and it still runs in the read-only sandbox.
- The AI never sees the numbers. The rows go to the screen, and the headline is worked out there from those rows. The AI's title is used only as a name; one that makes a claim is dropped. With no clear leader, or fewer than 10 counted, the headline is just the name.
- A saved conversation keeps the words "Chart: ..." and not the chart, so an old conversation never shows a stale or wrong one. Pin keeps the query and runs it again each time.
- Access did not change: admins with the `dashboard-ai-charts` feature on, 40 charts an hour each. Technicians never get it.
- A pinned chart carries its name over the headline only when the headline does not already say what is measured.
- In a comparison the leader is the strong blue and the rest are soft, as on the other pages.

**Revisit if:** two charts in one answer are often asked for, or people look for old charts in their conversations.
