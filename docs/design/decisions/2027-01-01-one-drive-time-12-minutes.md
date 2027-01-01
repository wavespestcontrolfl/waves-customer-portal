# 2027-01-01: One drive time, 12 minutes

**Decision:** Margins plans 12 minutes of driving for a visit, the same 12 minutes a finished visit gets when no trip matches it. It was 10. The reported cost of a mosquito quote uses 12 too.

**Context:** The owner: "We need to use the same numbers for everything. Check the margins lane for the drive time." The 12 minutes is the average drive between the stops planned for Monday, January 4. Then: "Yeah, 12 minutes."

**Reasoning:**
- The planned drive now reads the number in `job-costing.js` (`DEFAULT_DRIVE_MINUTES_PER_STOP`), so the two cannot differ.
- A visit with a matched trip still counts its real drive.
- No price moves. Prices are built with 20 minutes (`GLOBAL.DRIVE_TIME`), and changing that is its own decision.

**Revisit if:** the real drives on file settle on another average.
