# 2026-12-24 — Palm injection visits open the Complete service sheet

**Decision:** One-time and semiannual palm injections open the same one-screen sheet as roach, flea and rodent visits, in place of the Full form. The palm record (condition, palms treated, how many, what was seen) fills from the technician's note, and each answer can be changed. Products offer trunk injection, soil drench and foliar spray, never a house perimeter spray.

**Context:** The owner asked for every service still on the Full form to move off it. Palm injections came first because they repeat.

**Units:** Amounts stay in tsp, fl oz or gal (owner 2026-09-27: nothing in mL).

**What stays:** The customer's palm report, the one required answer (overall palm condition) and billing are unchanged. Termite pre-treatments and WDO inspections keep their own forms (owner, same day), and so does a visit combined with another service.

**Undo:** `GATE_TYPED_VOICE_FILL` off sends every typed visit back to the Full form; a revert sends back only palms.
