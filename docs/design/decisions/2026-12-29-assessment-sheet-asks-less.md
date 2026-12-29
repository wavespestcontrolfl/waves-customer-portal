# 2026-12-29: The Complete assessment sheet asks less

**Decision:** The Complete assessment sheet asks for the note, photos and the inspection credit, and nothing else.

- "How did it go" (Warm, Cold, Lost), "Recommended", "Call back on" and Completed / Incomplete are gone. So is "Consultation outcome" in Details.
- Photos show once, in the note's box, like the pest sheet. The note box asks "What did you find?".
- One "Build lawn assessment" button uses the visit's first five photos. A pest one is made on the Assessments page.
- The estimate is one thing: its status with "Open estimate", or "Create estimate" when there is none.
- A visit that did not happen is closed from Details: No-show, Cancel or No treatment needed.
- The one-time-to-plan list leaves out an assessment whose customer accepted an estimate on or after its day. It read a "won" mark on the assessment before.

**Context:** The owner, 2026-12-29, looking at the sheet: "Remove how did it go, warm, cold, lost", "Shouldn't it be one or the other?" of Recommended and the estimate, "we have the photos rendered in 2 different places", and of the won mark: "doesn't the estimate mark it as 1? Why do we need to mark the assessment as 1 as well?"

**Reasoning:** The estimate already says what was recommended and whether it sold. No screen showed the warm, cold and lost totals, and nothing acted on the call-back date.

**What this gives up:** New assessments no longer count toward won, warm, cold and lost by technician or lead source (`GET /api/admin/consultations/stats`, which no screen reads). Old answers stay on file. The server still accepts an outcome, so a phone on the older version can finish.

**Superseded:** The Completed or Incomplete question on the assessment sheet in [the contact row decision](2026-12-23-contact-row-and-full-form-on-every-complete-sheet.md).

**Revisit if:** Waves wants to see how many assessments turn into sales.
