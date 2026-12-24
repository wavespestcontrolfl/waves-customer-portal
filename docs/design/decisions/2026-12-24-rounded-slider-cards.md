# 2026-12-24: Rounded bars, in cards you swipe

**Decision:** The Dashboard's Overview opens with three slider cards: Revenue, Recurring revenue and Cash. Each slide is one big number, one plain sentence and a chart of thick rounded bars. A tab or a swipe changes the slide, and its bars draw as it arrives.

**Context:** The owner did not like the dashboards, asked how strong analytics teams draw charts, then picked a rounded style from the AI agents mock-up and asked for sliders that animate. They approved a sample page with made-up numbers before the build.

**Reasoning:**
- `SliderCard` and `RoundedColumns` are shared parts, so other screens can take the same look. `BarRow` has a `thick` option for the ranked version. Colors are `--waves-bar`, `--waves-bar-soft` and `--waves-bar-track`, sampled from the owner's image.
- The tabs are the shared `Tabs`, not the filled pills in the mock-up, because a selected tab has no filled box here.
- A slide redraws each time it is brought into view. Scrolling the page past a card does not redraw it.
- Phones have no hover, so tapping a column puts its figures in the headline.
- Recurring revenue uses the all-plans feed the Overview already used, not the dues-only bridge on Reports. The month opens at today's total less this month's change, so the steps always meet.
- Cash shows booked work only, the careful forecast. Red means below zero. Without a bank balance no bars are drawn.
- Recurring revenue left the Key numbers list, because the card now says it.

**Revisit if:** the slides hide something people miss, or the redraw gets in the way.
