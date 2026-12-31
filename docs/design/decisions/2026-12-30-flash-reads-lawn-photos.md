# 2026-12-30: Flash reads lawn photos instead of Neon

**Decision:** Gemini 3.8 Flash reads the lawn visit photos and the paired recheck (`MODEL_GEMINI_LAWN_ASSESSMENT`). This replaces the 2026-12-15 "neon" ruling for these two jobs only. The lawn assessment cards keep Neon.

**Context:** The owner approved a paid test, then said "Yes, go ahead." to switching from Neon to Flash. 16 past visits were read by each model and compared with the scores technicians confirmed.

| Model | Typical time | Past the 35-second limit | Scores given | Average miss |
|---|---|---|---|---|
| Neon | 56 s | 14 of 16 | 7 | 11 points |
| Helium | 26 s | 5 of 16 | 8 | 8.9 points |
| Flash | 23 s | 1 of 16 | 31 | 9.5 points |

**Reasoning:** Neon was cut off at 35 seconds on most visits and Flash then did the read, so technicians waited for nothing. The accuracy numbers rest on few scores, and many confirmed scores started from an earlier AI read, so they do not rank the models.

**Revisit if:** a faster model scores better on our own photos. Call reading was tested the same day (26 reviewed calls, 90 facts) and stays on GPT-5.6 Sol: 89 right, against 87 for GPT-6.2 Sol, which missed a voicemail.
