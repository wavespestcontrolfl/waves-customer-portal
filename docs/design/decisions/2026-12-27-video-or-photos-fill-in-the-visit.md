# 2026-12-27 — A video or photos fill in the visit

**Decision:** Every Complete service sheet gets Photos, and the services where a lap helps (trapping, bait stations, exclusion, lawn, tree and shrub) also get Video. AI reads the pictures and the talking and fills in the note, the named photos and, for traps and stations on a first visit, the pins and a swipe row of picture cards. Behind `GATE_VISIT_CAPTURE`, off until the owner has tried it at his house.

**Context:** Photos lived on a second screen, the technician wrote a description for each one, and trap maps were placed pin by pin. The owner wanted fewer clicks, AI that looks at the pictures itself, and detail for customers without more work for technicians.

**Reasoning:** One lap with talking replaces the separate photo steps, so nothing is photographed twice. AI only drafts: the technician sees every pin and can drag it, a trap nobody could place waits for a hand, and Complete saves the map so there is no Save step. Pins go on the county aerial photo, never on Google's picture. A check visit has no Video or Photos on the trap map, because only what changed is worth a tap. The raw video stays with staff. A month's spending stops at `VISIT_CAPTURE_MONTH_CAP_CENTS`. Photos are optional: the close-out check no longer guesses that rodent, termite, tree and inspection visits need two (WDO keeps its two).

**Revisit if:** pins from the test are more than a step or two off, reads cost more than expected, or technicians skip the video.
