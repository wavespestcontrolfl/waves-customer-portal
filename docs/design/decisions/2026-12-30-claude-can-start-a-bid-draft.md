# 2026-12-30: Claude can start a bid's Draft and read what it wrote

**Decision:** Claude's key may start Draft on a bid and open its result (owner 2026-12-30, "Yes, build the nexus.", dictated, to "Should I build that access?"). This replaces the last line of [the look-up screens decision](2026-12-30-claude-opens-the-rest-of-the-look-up-screens.md), which kept starting a draft shut.

**Limits:** Each start is one paid AI read, so Claude starts one only when the owner asks for that bid. It reads files already on the bid and cannot upload one. Every other screen that takes a file stays shut. Each start is written to the audit log first, and the Access switches still apply.

**The look-up stays a look-up:** opening the page lists the files and fetches none. Only the paid read opens Gmail or SAM.gov (`fetchFile`, `server/services/bid-desk/draft.js`).
