# 2026-12-29: The Brief says in Know when something did not load

**Decision:** When a read behind the Brief fails, Know says "Some of this visit could not load." in red, first. It goes away with the next answer that has everything.

**Context:** Owner, 2026-12-29, after an audit of the Brief: check "the no section" (Know). A failed read of the gate codes, pets, label warnings, customer requests, past visits, Away Watch, home note or price only left its line out. The stop then looked like a home with nothing to know. The one message there was sat at the bottom, under More, and only showed when no answer came at all.

**How:** each of those reads calls `noteMiss()` (`server/services/read-misses.js`) as it gives up, and the answer carries `incomplete: true`. A new read on the Brief that hides its own failure must do the same. A visit withheld because it now belongs to another technician does not say it.
