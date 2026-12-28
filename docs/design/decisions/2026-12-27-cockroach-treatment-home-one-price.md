# 2026-12-27 — A new cockroach treatment for a home is one price

**Decision:** Every new stand-alone cockroach treatment for a home is $350 for two visits, whatever the roach or the home's size. It was $202.50, $239 or $289 by footprint.

**Context:** The owner said "It'd be 350 flat" and, asked about four prices, "Just do the 350 for now". Whole-home and business prices wait on the owner. The first-visit roach fee a pest plan adds ($119 to $249) is unchanged.

**Reasoning:** The German cleanout has been $350 for two visits since 2026-12-26, and the owner sees almost only German roaches, so two prices for the same work made no sense. A saved quote keeps its own price, read from its stored row (`estimate-german-roach-replay.js`). Size no longer prices the job, so a website visitor whose home was not measured gets the price instead of a call-back.

**Revisit if:** the owner sets whole-home or business prices.
