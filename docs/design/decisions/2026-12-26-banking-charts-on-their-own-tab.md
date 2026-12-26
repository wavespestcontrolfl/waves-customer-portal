# Banking has a Dashboard tab

**Date:** 2026-12-26. **Replaces:** the Cashflow section and its History view in Banking.

**Decision:** Banking's sections are Payouts, Dashboard, Forecast and Exports. The Dashboard holds two cards in the look of [the Quotes Dashboard](2026-12-25-quotes-charts-on-their-own-tab.md): what came in and went out over time, and what it was spent on. The owner saw a picture of it and said it looks good.

- The same light-blue dropdown sets the time: this month, 30 days, 90 days, 6 months (the usual one), this year or last year. There is no search box, because there are only two charts.
- In is customer payments. Out is expenses and Stripe's fees. The six biggest categories are listed, Stripe fees always have their own line, spending with no category says so, and the rest is one line at the end. The lines add up to everything that went out.
- Forecast is a section of its own and is still the owner's only. Links to the old Cashflow section open the Dashboard.

**Left out:** any two dates, and the weekly or monthly buttons. Up to 90 days is drawn by week and longer by month. Exports still takes any two dates.

**Revisit if:** the owner needs the figures between two dates on screen.
