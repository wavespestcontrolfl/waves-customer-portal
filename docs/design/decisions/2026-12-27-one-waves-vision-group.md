# Waves Vision switches sit under one title (owner 2026-12-27, "Fix this UI, please")

Settings, Notifications shows every glasses switch under the one title Waves Vision: Spoken alerts, Commands, then the six alerts. The first two no longer say "in the glasses" or "from the glasses", because the title does. With no glasses switch to show, the title stays away.

Each alert's name starts at the left edge, and its sound button sits beside Ring.

A switch in a dialog keeps its 28 by 16 shape on a phone. The 44px rule for dialog buttons in `client/src/index.css` skips `.ui-switch`, which has its own 44px tap area.
