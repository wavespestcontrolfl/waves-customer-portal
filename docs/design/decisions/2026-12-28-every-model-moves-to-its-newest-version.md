# Every model moves to its newest version

**Date:** 2026-12-28. **Owner:** "Whatever the best model is, choose that", "and check what other models we're using, and we need to update as well."

- Every Opus 5.5 job runs on Opus 5.6 and every Sonnet 5.5 job on Sonnet 5.6. The prices are the same.
- Customer reports and the lawn diagnosis write-up run on GPT-6.2 Sol, the pest photo second look on GPT-6.3 Astra, the lawn photo tie-break on Fable 5.2. Each costs less than the model it replaces.
- Kept, because a newer model is not known to be better there:
  - Reading call details (GPT-5.6 Sol, Opus 4.8 behind it) and the voice judge: moved only after a new test on real calls.
  - Live phone voice (Sonnet 5): Sonnet 5.6 cannot turn thinking off, so callers would wait.
  - Reads a technician waits on (GPT-5.6 Luna): picked for speed.
  - Photo reading (Gemini): each job was picked by a test on our own photos.
- Undo: set the job's `MODEL_*` variable back to the old model.
