# 2026-12-23 — Termite treatments get a short completion form

**Decision:** Trenching, liquid, foam and spot termite treatments open a form laid out like the lawn one: note, two required photos and an optional posted-notice photo, how the work was done, products, notice posted, customer home. The app works out the product name, EPA number, strength and ounces, and fills the feet from a map trace. The termite type, evidence and areas are read from the note on the phone (no AI call) and shown as chips the tech can tap off. New-construction pre-treats, WDO inspections and the slab certificate keep the full form.

**Context:** The owner asked for the technician forms to mirror the lawn form, saw this one mocked up, and answered "Ok go" to building it with a reminder when the note does not say which termites.

**Reasoning:** A tech should only enter what the app cannot know. So the server no longer requires the termite type, asks for linear feet only on trench and rod work, and accepts a treatment visit with no activity score (its trend gets no new point from these visits). A missing type shows a reminder and never holds the visit. The posted notice stays a deliberate tap, never read from the note, and trench or rod work still cannot complete without it.

**Revisit if:** Treatment records often arrive with no termite type, or technicians keep opening the full form to finish.
