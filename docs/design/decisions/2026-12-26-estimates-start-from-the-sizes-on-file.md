# 2026-12-26 — Estimates start from the sizes on file

**Decision:** A new estimate uses the lawn size, grass, beds and palms on the customer's file first, and the satellite only for what is not saved. The plugging question shows the lawn size and never fills it in.

**Context:** The owner quoted plugging and the screen did not show the lawn size, though the customer had one on file. The estimate tool never read any saved size: it priced every new estimate from the satellite, also for lawns we had measured.

**Reasoning:** A size we recorded beats a satellite guess. The word after the size says which one it is ("on file" or "estimate"), and a size typed on the estimate has no word. The saved value counts only when the address and unit match, and a home's bare `property_sqft` does not count, because older quotes stored the house size there. Plugging is still priced only from the area to plug (owner 2026-10-31). A failed lookup says so once, with Retry. Plugging alone no longer asks for the lot, which its price does not use. It changes prices, so it has a switch (`GATE_ESTIMATE_SAVED_SIZES`).

**Revisit if:** saved sizes turn out to be older or worse than the satellite's.
