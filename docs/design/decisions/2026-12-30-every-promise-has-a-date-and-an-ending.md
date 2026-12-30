# 2026-12-30 — Every promise Waves makes has a due date and a real ending

**Decision:** A promise Waves made always has a due date, and it stays open until it is done, not needed or moved. It no longer closes itself after 30 days. This reverses the 2026-11-16 age-out for Waves' promises. A customer's own promise still expires.

| Promise | Due when no date was said |
| --- | --- |
| Quote, report, paperwork, technician follow-up | 24 hours |
| Callback | 4 staffed hours |
| Come out or re-treat, photos or information, anything else | 3 days |
| Reschedule link | None: its own worker sends it |

| Ending | What it needs |
| --- | --- |
| Done | How: call, text, email, quote or visit |
| Not needed | Why: customer said no, settled, duplicate or wrong number |
| Moved | A new date still ahead, and the customer already told |

**Context:** The owner, 2026-12-30: "there needs to be a due date. It also needs to be resolved. Like there's resolve around certain things that need to be cleared." He was shown both tables and said "Just go ahead and do it."

**Reasoning:** 34 of 57 open promises had no date, so nothing ever called them late, and an untouched one vanished after 30 days with nobody told. The rules live in `call-commitments.js` (dates) and `promise-endings.js` (endings).

**Not in this change:** a visit promise still closes when the visit is booked, and a money or complaint promise can still be cleared by any staff member. Done on the Voicemail list asks nothing: it closes the call itself.

**Revisit if:** the late list grows because promises are recorded that nobody made.
