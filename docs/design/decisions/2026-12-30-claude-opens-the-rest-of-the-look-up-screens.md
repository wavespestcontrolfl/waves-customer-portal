# 2026-12-30: Claude opens the rest of the look-up screens and 17 more changes

**Decision:** Claude's key opens every admin screen found to only look something up: 621, up from 408. It may also make 17 more changes from the screens (owner 2026-12-30, "Yes", to "take the 18 changes and the remaining look-only screens"). Ask Waves on the owner login opens the same screens.

**How a screen gets in:** The scan opens what it can follow to the end. 200 screens it could not follow were read by hand, and `scripts/claude-read-by-hand.json` keeps what was seen on each and why it is safe. Anything new on such a screen shuts it again.

**Still shut:** screens that change something, call an outside or paid service when opened, or only hand over one file. Sign-ins, passwords, staff permissions, feature switches, the glasses pass, the agent activity screen (it shows approval codes) and Claude's own access. The eighteenth change, starting a bid draft, was left out here and [opened later the same day](2026-12-30-claude-can-start-a-bid-draft.md).
