# 2026-12-23 — Bait stations are added, moved and retired on the Complete service sheet

**Decision:** A termite or rodent bait station visit has a Bait stations card with an "Edit map" button ("Add stations" when there are none). It opens the full form's map tool in the page. "No stations on the map" and "no pin" now point there instead of to the Full form. Any technician on the visit may retire a station, after a "Retire station 4?" question.

**Context:** The owner asked whether station visits still need the Full form. Editing the map was one of the reasons they did; "Inspection only" is the other, and comes next.

**Reasoning:** The map saves when the tech taps Save map, not when the visit is completed. The note reader and the completion both work from the stations on record, so a new station has to be on record before the note can name it. A map edit therefore stays even if the visit is not completed. The save refuses, and writes nothing, when someone else changed the stations meanwhile. A saved add or retire means the report is written again; a moved pin does not. While the map is open, the report, Complete, Close and Full form wait. Rodent trap visits keep the Full form.

**Revisit if:** Techs retire stations by mistake, or the map is too small to place pins on a phone.
