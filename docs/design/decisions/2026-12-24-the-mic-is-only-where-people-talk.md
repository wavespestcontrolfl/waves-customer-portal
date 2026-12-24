# 2026-12-24 — The mic is only where people would talk

**Decision:** Dates, times, dropdowns and short one-line boxes (names, titles, codes) have no talk-to-text mic. Search bars, large text boxes, street addresses, and one-line boxes that ask for a message, note, reason, description or question keep it (`takesSpeech` in `client/src/lib/dictationInsert.js`). This reverses [2026-12-24-talk-to-dates-and-dropdowns.md](2026-12-24-talk-to-dates-and-dropdowns.md), except its Messages search words. It goes further than [2026-12-24-no-mic-on-date-and-time-boxes.md](2026-12-24-no-mic-on-date-and-time-boxes.md), which kept the mic on long dropdowns and the Messages Send dropdown.

**Context:** The owner, seeing the small yellow mic on dates: "It just doesn't fit."

**Reasoning:** A tap picks a date or a choice, and a name or a code has to be spelled exactly. Speech is faster only for sentences and addresses. The code that read spoken days for those boxes (`VoicePickers.jsx`, `dictation-when.js` and its route) had no other user and is gone. The Intelligence Bar still reads spoken days.

**Revisit if:** staff ask to talk to one of these boxes again.
