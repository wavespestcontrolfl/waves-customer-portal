# December 31, 2026 — An entrance goes live after one clean entry

**Decision:** With `GATE_ENTRANCE_AUTO_SCAN` on, the entrance scan runs every night after the vans' trips are linked. In a neighborhood known to be gated, an entrance a van came in through and then reached the home goes live at once, with no office tap. A spot where the van stopped, turned around and then came in somewhere else is saved as a resident gate nobody is sent to. A spot with both waits for the office. On a stop, one "Resident only" tap blocks the gate where the phone stands for everyone, and the office gets one bell for that neighborhood.

**Context:** The resident gates of our gated neighborhoods open only for a transmitter: no code, nobody to ask. The owner was sent to two of them in one day. Since December 19 the scan only suggested entrances, the office had to tap Scan and then Verify on each, and a "resident only" report from a visit paused the gate the visit had been sent to, even when the technician stood at another one. That report also said "Office notified" while nothing told the office.

**Owner:** "I think an entry should go live after one clean entry. I'd like to have less technician work." This reverses the December 19 rule that the scan never verifies by itself.

**Reasoning:**
- A van that got in without a transmitter and reached the home is the proof the office was being asked to confirm by hand.
- Known to be gated means a code on file or an access entry the office confirmed (a customer's unreviewed note does not count), or an entrance a person saved or answered. A stop of 20 seconds or more counted too until [January 2](2027-01-02-a-van-stop-is-no-proof-of-a-gate.md). Without one of these the scan still only suggests, so an open neighborhood does not get a pin that Directions would stop at.
- The track cannot tell a visitor gate from a resident gate someone opened for the van. That case is what the one tap is for. A gate a person blocked is never put live by a later scan, and an entrance the scan put live is paused for the office when a later trip is turned back there.
- Each change the scan makes leaves a `gate_observations` row whose note starts with "Scan:".
- Advised by Fable.

**Revisit if:** vans are sent to a gate that would not open more than once a month, or the nightly scan runs long enough to delay the 1:40 AM job.
