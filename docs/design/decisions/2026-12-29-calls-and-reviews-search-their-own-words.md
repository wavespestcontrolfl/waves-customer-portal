# 2026-12-29: The Calls and Reviews searches understand their own words

**Decision** Calls understands "missed", "voicemail", "answered", "incoming" and "outgoing", and also reads the call's summary and notes. A search that finds more than 1,000 calls has Load. Reviews understands "5 star", "unanswered", "answered" and the location's name. Both understand days ("last week", "dec 19", "since 12/1"), and all of it works together with any other word: "missed last week", "1 star venice".
**Why** The owner asked for searches that know what is being looked for in each area (owner 2026-12-29).
**Superseded** The Calls search that stopped at 1,000 without saying so.
**Retained** "Missed" follows the Voicemail list's own rule (`whereMissed`). Every filter button stays.
**Shared** `server/services/typed-search.js` reads a section's words and days; Email uses its date filter.
