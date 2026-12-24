# 2026-12-23 — Mosquito visits get a short completion form

**Decision:** The monthly and seasonal mosquito plans and the one-time spray open a form laid out like the termite and trapping ones: a note, three optional photos, one question (standing water: none, dumped, or could not dump it) and the mosquito protocol's products. The barrier products start on, with their amounts worked out from the property: the close-out's own mosquito area (reviewed, else the estimate's, else the lot less the house), 1 gallon per 1,500 sq ft, at the protocol's rate per gallon. The tech can turn a product off or type the gallons used, and types them when no size is known.

**Not asked or shown (owner):** the mosquito level, the "From your note" chips, "The report will say", and a warning when it is too soon to spray again. The note is still read on the phone (no AI call) for the places sprayed, the water sources and the recommendations, which the server screens before they reach the report.

**So:** `mosquito_event` no longer requires `activity_level`. The lane finding "Breeding source could not be removed" used to read on the report as no breeding sites found; it no longer does.

**Unchanged:** misting systems, and visits grouped or combined with another service.
