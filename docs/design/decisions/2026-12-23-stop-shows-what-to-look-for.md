# 2026-12-23 — A stop shows what to look for this month, and what was used last time

**Decision:** Under "Good to know", a stop shows the products and amounts put down the last time this service was done at this address, then the problems of its service that peak in the visit's month. Tapping a problem opens its pictures, how to tell it, what to check and what it is confused with, over the stop.

**Context:** The owner asked for a fuller "Good to know" and useful things that pop up within the screen, and approved this step on 2026-12-23.

**Reasoning:**
- Nothing here is new advice. Every fact is an owner-approved Pest ID entry (`server/services/species-staff-entry.js`); a draft entry never shows.
- The owner's own field-check list comes first, then the common, urgent and most seasonal. A long list shows five, and the rest are one tap away with their number, so nothing is dropped silently.
- A one-problem job (roach, flea, bed bug, palm injection) has no list.
- "Used last time" passes over a visit that recorded no product, and counts a callback. When a visit cannot be tied to the address, it says it could not be checked, never "none". An amount flagged as a typo is left out.

**Revisit if:** technicians never open the list, or it pushes SOP and Tank too far down.
