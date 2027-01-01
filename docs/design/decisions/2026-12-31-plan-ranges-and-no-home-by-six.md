# Each plan moves within its own range, and nobody has to be home by 6

Owner, 2026-12-31.

**Ranges.** "Let's do 14 days for quarterly visits", then "monthly can be 8 days. Bi-monthly 11, quarterly 14." The rest as proposed to him that day.

| Plan | May move up to | Never closer to another visit of the plan than |
| --- | --- | --- |
| Quarterly, semi-annual, annual | 14 days | 60 days |
| Every 2 months | 11 days | 40 days |
| 6-week lawn (also stays in its own round) | 7 days | 30 days |
| Monthly | 8 days | 21 days, 30 for lawn |
| One-time visit | 5 days | none |

The range counts from the visit's original date, so nightly moves never add up. The gap also counts the last finished visit. The table in code is `PLAN_MOVE_RULES` in `server/services/auto-dispatch/flex-tier.js`.

**Late finish.** "I think we can run late", for "my own days and tech days, all days". It replaces the 2026-11-29 `home 6` rule. The route check now ends a day at 8:00 PM, drive home included.

**What did not change.** The last job starts at 5:00 PM. Online booking keeps its 4:00 PM last start. A technician with set work hours is done and back by the end of them. Ads still count today as open only while a job can end by 6:00 PM.
