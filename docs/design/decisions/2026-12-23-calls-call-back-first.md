# 2026-12-23: The Calls tab puts calls to return first

**Decision:** Messages › Calls has two sections. Call back holds voicemails and missed calls nobody has returned, and calls
where staff promised a callback that is still open, with Call, Done, Text and Lead (unknown callers). Other calls are one
line each, with no buttons until opened. The Missed and Answered boxes are gone; All and Voicemail stay as filters. Everything else about a call is
inside it: next step, summary, recording, Transcript, and Details with its source and call intelligence.

**Context:** The owner approved this layout from three mockups on 2026-12-23, then again as a mockup on top of the
one-word Calls tab (#10731), with Done as the second button.

**Reasoning:** The server already knows which calls wait (`?waiting=1`), so the section and Needs you agree, including on
leaving out missed calls older than seven days. Done was added to the mockup because without it a missed call that needs no
return would stay. A promised callback has no Done; it leaves when the promise is kept or closed in Details. "Returning
caller" is gone from the row, which replaces that part of the call-row decision of the same day. A computer still sorts the
other calls by time and source.

**Given up:** listing only answered calls.

**Revisit if:** Needs you makes the Call back section a repeat nobody uses.
