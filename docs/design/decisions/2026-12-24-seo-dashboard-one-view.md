# 2026-12-24 — The SEO Dashboard is one view

**Decision:** The SEO Dashboard is one screen with no tabs of its own. A Rankings card splits the tracked keywords into page one, not on page one and not checked, with the top-three, map pack, AI Overview, up and down counts under it. One blank search box sits over the keyword list. Each keyword is one line: where it stands in words, what changed since the check before, and its map pack place. An AI Overview sources card shows only when Google's sources were read.

**Context:** Admin audit, SEO section (owner 2026-12-19 program: phone first, search over filters, data as charts, each fact once). The Dashboard had two tabs, ten figure tiles, two rows of filter buttons and a seven-column table that scrolled sideways on a phone. Four tiles restated one citation count, a keyword that left page one read as "no change", and three empty states named an environment switch.

**Reasoning:** A rank check reads Google's first page only, so the honest standing is "#4", "Not on page one" or "Not checked"; an average over the few keywords that rank misleads. Keywords that moved lead the list, so Biggest Gains and Biggest Drops are now the top of the same list. Typing a town or a service finds every keyword the town and service buttons found. Figures that depend on reading Google's sources stay off the screen until sources are read, instead of showing zeros.

**Retained:** Both reads (`/admin/seo/rankings`, `/admin/seo/ai-overview`), every tracked keyword, the map pack place, and the "AI cited" fact from the 2026-12-22 note, shown on a keyword when it is true. The AI Visibility tab that note kept is now part of this one view: how many searches show an AI Overview, which sites are cited, and where Waves is missing. Mention and citation rates from the AI assistants stay in Links, Mentions, where they already were.

**Removed:** The Legacy GEO Score, Source Coverage, AIO Source Rate and Source Appearances tiles, the average position, the per-keyword trend line (weekly checks give it two points), the effort badge that always read "Medium", and a "Sync & Generate SEO Report" button no state could reach.

**Revisit if:** the AI Overview source sweep runs again (the sources card fills by itself), or rank checks start reading past page one.
