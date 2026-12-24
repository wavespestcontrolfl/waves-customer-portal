# 2026-12-23 — No On site button on the schedule's stop card

**Decision:** The stop card's main button goes from Go straight to Close out. Nobody taps On site there. This replaces the middle step of 2026-12-22-schedule-one-button-stop-card.md.

**Context:** The owner asked to remove the button because the truck's GPS already marks the arrival.

**Reasoning:** The status line still shows En route and On site, and the GPS still sets them. Close out shows during the drive too, so a visit whose arrival the GPS missed can still be finished. Such a visit has no arrival time and sends no arrival text. The technician Today screen keeps its own On site button, because this request was about the schedule card.

**Revisit if:** GPS arrivals are missed often (audit action `gps_arrival.not_marked`).
