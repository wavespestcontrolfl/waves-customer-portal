# 2026-12-26 — The pest sheet also finishes the termite bait station visit, and all three at one stop

**Decision:** The pest visit's Complete service sheet also finishes the same stop's termite bait station visit, as it already does the rodent one. A stop with pest, rodent and termite visits is finished on one sheet, with one report and one text.

**Context:** The owner asked for pest and termite together, for all three, and for a switch to turn it on and off.

**Rules:**
- Everything in 2026-12-24-pest-and-bait-stations-one-sheet.md and 2026-12-24-pest-and-bait-stations-one-report.md holds for the termite visit too. Each visit keeps its own completion, record, price and invoice.
- With both kinds on the sheet, each card says which: "Rodent bait stations", "Termite bait stations". The button reads "Send and finish all 3", or "Send and finish 2" with one left open.
- After the pest visit, the rodent visit is sent, then the termite visit. One that fails stops no other and has its own Retry.
- Rodent bait goes on the rodent visit and termite bait on the termite visit. A termite spray stays on the pest visit.
- The report takes one section of each kind, and each kind has its own station map.
- On the pest report the termite visit prints as a section, not as the full termite dashboard. That dashboard stays on the termite visit's own report.

**Undo:** `GATE_FINISH_PEST_AND_TERMITE` off. The rodent visit keeps its own gate, `GATE_FINISH_PEST_AND_BAIT`. Reports already joined stay joined.
