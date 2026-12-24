# 2026-12-24 — Staff can talk to date, time and dropdown boxes

**Decision:** Every staff date box and time box, and every dropdown with six or more choices, has the small yellow mic inside it (`VoicePickers.jsx`). It shows at rest, because on a phone a tap on the box opens the system's picker. The Send dropdown in Messages has it too and takes a spoken time. In Messages, words such as "show me the unread texts" said into the search bar open that filter. A spoken request in any search bar is trimmed to what it asks for: "all the WaveGuard Bronze customers" searches "Bronze".

**Context:** The owner: "Like anything we click, we just talk." The shared mic (`FocusedBoxMic`) skipped dates, times and dropdowns.

**Reasoning:** Speech beats a date wheel or a long list. One-tap buttons and short dropdowns stay as taps, which are faster. The day and time are read by code (`services/dictation-when.js`, on the Intelligence Bar's `voice-words.js`), so only the transcription is paid, under the existing `GATE_SERVER_DICTATION`.

**Limits:** Speech fills a box and never presses a button. Two possible days show as buttons; a vague time ("Friday evening") changes nothing and asks. A dropdown asks for a tap first, because some save as soon as they change.

**Revisit if:** the mics crowd a form, or staff do not use them.
