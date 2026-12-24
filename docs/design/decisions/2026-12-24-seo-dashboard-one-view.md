# 2026-12-24 — The SEO Dashboard is one view

**Decision:** The SEO Dashboard is one screen with no tabs of its own: the report charts first (Google rankings and Google clicks as one pair, swiped on a phone and side by side on a desktop, then AI answers), then every tracked keyword under one blank search box. Each keyword is one line: where it stands in words, what changed since the check before, and its map pack place. The AI answers chart draws "leaves us out" only for answers whose sources were read.

**Context:** Admin audit, SEO section (owner 2026-12-19 program: phone first, search over filters, each fact once). The Dashboard had two tabs, two rows of filter buttons and a seven-column table that scrolled sideways on a phone. A keyword that left page one read as "no change", and three empty states named an environment switch. The charts are the ones the owner picked on 2026-12-24 ([rounded bars under one big number](2026-12-24-rounded-report-charts.md)).

**Reasoning:**
- A rank check reads Google's first page only, so the honest standing is "#4", "Not on page one" or "Not checked". The rankings chart counts checked keywords only: one that was not checked was not looked for, so it is not "not found".
- The weekly check sees that an AI answer is there but seldom reads who it names. An answer nobody read the sources of is drawn as an answer, never as one that leaves us out, and the line under the number says only what was read.
- Keywords that moved lead the list, so Biggest Gains and Biggest Drops are now the top of the same list.
- Typing a town or a service finds every keyword the town and service buttons found.

**Retained:** Both reads (`/admin/seo/rankings`, `/admin/seo/ai-overview`), every tracked keyword, the map pack count and place, the date of the check, and the "AI cited" fact from the 2026-12-22 note, shown on a keyword when it is true. The AI Visibility tab that note kept is now part of this one view: the AI answers chart, and under the list the searches that leave us out with who is named instead. Mention and citation rates from the AI assistants stay in Links, Mentions, where they already were.

**Removed:** The average position (an average over the few keywords that rank says nothing about the rest), the per-keyword trend line (weekly checks give it two points), the effort badge that always read "Medium", the ranking of cited sites (each site still shows on its keyword), and a "Sync & Generate SEO Report" button no state could reach.

**Revisit if:** the AI answer source sweep runs again (the chart and the list fill by themselves), or rank checks start reading past page one.
