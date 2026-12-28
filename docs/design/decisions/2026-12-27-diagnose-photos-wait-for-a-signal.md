# December 27, 2026: Diagnose photos taken with no signal wait on the phone

**Decision:** When Diagnose cannot send photos for want of a signal, it keeps them on the phone and says so in one red line. They are read by themselves when the signal comes back with Diagnose open, or when Diagnose is next opened on that visit. They wait for the login that took them only, and go once they are read or taken off. Diagnose opens with no signal for a login that has it.

**Context:** Owner, 2026-12-27: "build it", on the plan where photos queue on the phone with no signal and the screen says so.

**Reasoning:** Diagnose was already tapped for those photos, so reading them later is the same paid read, not a new one. Nothing is read in the background: an answer nobody is looking at helps nobody on the visit. A read the server refused does not wait, since the signal was not the problem.

**Revisit if:** photos are often left waiting on visits nobody opens again.
