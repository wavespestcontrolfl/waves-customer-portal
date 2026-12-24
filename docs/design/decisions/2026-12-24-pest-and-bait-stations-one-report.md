# 2026-12-24 — A pest visit and a bait station visit finished together make one report and one text

**Decision:** When a technician finishes a rodent bait station visit on the same sheet as the pest visit of the same stop, the bait station results print as a section of the pest report. The customer gets the pest visit's text and report email, and no second one.

**Context:** A stop often has both visits. Finished one by one, they send two texts and two reports. The owner approved a mockup of one sheet, one report and one text.

**Rules:** They stay two visits, each with its own completion, price and invoice. The pest visit is finished first, so a problem with the bait station visit never holds back the pest report. The two join only for the same customer, address, day and technician, and only when the pest visit was performed and the customer did not decline the bait station visit. The report lists the products of both. Any doubt leaves both visits as they were.

**One exception:** A bait station bill the customer still has to pay sends its own text with its own pay link. The pest text carries only the pest bill's link, and an unpaid bill must not go unsent.

**Undo:** `GATE_FINISH_PEST_AND_BAIT` off. Reports already joined stay joined.
