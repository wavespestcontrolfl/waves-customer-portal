# 2026-12-23 — A handled alert leaves the iPhone screen

**Decision:** When an alert is read, cleared or finished in Waves, on any device, its banner comes off the staff member's iPhone. One that is still open stays.

**Context:** The owner saw "Finish Tom S.?" on the lock screen with about 100 other Waves alerts and asked whether closing out clears them (owner 2026-12-23). It did not: nothing in the app removed a single alert.

**Reasoning:**
- Handled is read from the bell row, the technician card or the staff chat message each time, by the rules the bell and Today already use. Hooking each of the twenty-odd places that read or close a row would miss the next one.
- Each send has its own key, so taking down an old alert never removes the same alert rung again.
- A background push alone is not enough: iOS limits and drops them. The open app also asks, which covers the usual case, an alert handled in the app itself.
- An alert that leaves the feed on its own (a visit card after its day) leaves the phone too.

**Not covered:** alerts sent before the phone has Waves Admin 1.13, alerts with no row behind them (an incoming call, a test), and the home-screen web app.
