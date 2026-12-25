# 2026-12-25 — The field icon opens Schedule, not Today

**Decision:** A technician who opens Waves lands on Schedule from every door: the saved phone icon, an old `/tech` icon, a spoken alert, and an office page they may not open. With no signal the icon still opens Today, the page kept on the phone.

**Context:** The owner moved a technician's landing page to Schedule on December 23, and alerts on December 24 (2026-12-24-alerts-open-schedule.md). The iPhone app follows that. An icon saved from Safari, the spoken alert and the setup sheet for new hires still opened the older Today page, with the "Up next" card the owner took off Schedule.

**Reasoning:**
- The icons start at `/admin/`, which already decides where a login lands. There is no second rule to keep in step.
- Arrivals marked on Today with no signal are sent from Schedule too, so nothing waits on Today.
- An iPhone keeps the address an icon was saved with. An icon saved from `/admin/today` before this change still opens Today until it is removed and saved again.

**Not covered:** Today still opens from its own address, for what 2026-12-24-show-more-is-the-whole-brief.md lists as only there.

**Revisit if:** the Today page is removed.
