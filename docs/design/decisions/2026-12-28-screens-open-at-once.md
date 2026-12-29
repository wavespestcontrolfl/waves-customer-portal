# December 28, 2026 — Screens open at once and hold still

**Decision:** Six rules for every staff screen, contract rule 28. (1) The page frame and buttons appear immediately. (2) A screen you have already opened shows its last copy first. (3) Nothing on screen moves when more data arrives. (4) A screen opens with at most 3 requests, all sent together, and never the same one twice. (5) Each request uses at most 25 database lookups and usually answers within 0.3 seconds. (6) Money and customer-message buttons stay locked until the data is fresh.

**Context:** The owner said the screens feel jumpy, "especially when I load into the screen, kind of jumps up", and asked for the portal to be as fast as the best business software, with a rule for how screens load. Production showed one Schedule open using at least 676 database lookups, with the same day read three times at once.

**Reasoning:** The fast products show what they already have, then correct it quietly. Most of our jumps come from a screen that replaces itself with "Loading" and then drops everything in. Rule 6 keeps a saved copy from ever being the reason someone charges or texts the wrong thing. Saved copies stay in memory while the app is open: no customer list is written to a phone for this.

**How each part is checked:** `server/tests/loading-screen-ratchet.test.js` blocks a new screen that hides itself behind a loading message; its list of old ones can only shrink. The server log names every request over 25 lookups or 0.3 seconds (`[admin-timing] slow request`). The rest is checked by eye and by each screen's own tests. Existing screens are not all there yet: they are fixed section by section.

**Revisit if:** the measured open times on the phones stay slow with these rules met, or a saved copy leads someone to act on old data.
