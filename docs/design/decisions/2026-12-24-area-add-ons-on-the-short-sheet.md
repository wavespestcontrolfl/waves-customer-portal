# 2026-12-24 — Area add-on visits finish on the Complete service sheet

**Decision:** A visit whose own service is an area add-on (bed pre-emergent, fire ant yard, hard-surface weeds, lawn insect spot, yearly lawn insect preventive, web sweep) opens the short sheet. The five that apply a product open with that product at its label rate. The tech types the treated square feet, and the total follows. The web sweep has no product and finishes on its Work done row.

**Rules kept:** The rate comes from the add-on program in `protocols.json`, found by product id, as on the Full form. A rate the server holds back (label not verified, wrong grass) starts blank with the reason shown. The sheet waits for the rate and the treated square feet, as the Full form does. The server still works out the recorded total from the two.

**Limits:** A pest or lawn visit with an add-on attached stays on the Full form, which records both. So do inspection-only and deferred visits.

**Also changed:** The Full form shows these visits' own places, findings and work choices in place of the general ones, because both forms read one list.

**Undo:** `GATE_LANE_VOICE_FILL` off sends every specialty visit back to the Full form; a revert sends back only these six.
